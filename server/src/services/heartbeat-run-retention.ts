import { heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { logger } from "../middleware/logger.js";

/**
 * Payload retention for finished heartbeat runs.
 *
 * A run row carries prompt-sized payloads that only matter while the run is
 * live or about to be resumed: the stdout/stderr excerpts (the full log is in
 * the run log store), the rendered wake/task context in `context_snapshot`,
 * and copies of the provider output in `result_json`. Kept forever they make
 * `heartbeat_runs` the largest table and its main source of disk reads.
 *
 * After the retention window this slims those columns in place. It keeps
 * every identifier and small field that list, audit, accounting, recovery and
 * delivery queries read, and the column shapes stay valid for every reader:
 * - `context_snapshot`: small top-level values stay as they are; large ones
 *   keep only short scalars and IDs (see `slimRunContextSnapshot`);
 * - `stdout_excerpt`/`stderr_excerpt`: the last `EXCERPT_TAIL_CHARS`;
 * - `result_json`: drops the raw `stdout`/`stderr` copies (when the row is
 *   picked for its excerpts or snapshot).
 *
 * A run is only slimmed once a newer run exists for the same agent and issue
 * (or the issue is closed), so the run a resumed session compares against
 * stays complete. Rows are picked by their stored (TOAST) column size, which
 * Postgres reads without decompressing them, so a sweep is a cheap heap scan,
 * and a slimmed row carries a marker so it is never picked again. Each write is guarded by the row's
 * `xmin`: a row that changed since it was read is left for the next sweep.
 */

export const HEARTBEAT_RUN_RETENTION_DEFAULT_DAYS = 7;
const TERMINAL_STATUSES = ["succeeded", "failed", "cancelled", "timed_out", "interrupted"] as const;
const CLOSED_ISSUE_STATUSES = ["done", "cancelled"] as const;

/** Characters kept from the end of each excerpt. */
export const EXCERPT_TAIL_CHARS = 2048;
/** Stored excerpt size above which it certainly holds more than the kept tail. */
const EXCERPT_PICK_BYTES = EXCERPT_TAIL_CHARS * 4 + 4;
/** Stored snapshot size, in bytes, above which a snapshot is worth slimming. */
const LARGE_SNAPSHOT_BYTES = 4096;
/** Serialized size above which a top-level context value is reduced. */
const LARGE_CONTEXT_VALUE_CHARS = 1024;
/** Longest string kept inside a reduced context value. */
const SHORT_STRING_CHARS = 256;
/** Nesting kept inside a reduced context value. */
const CONTEXT_SKELETON_DEPTH = 3;
const BATCH_SIZE = 50;
const MAX_BATCHES_PER_SWEEP = 20;

/** Rendered prompt material: rebuilt for every run, never read back. */
const DROPPED_CONTEXT_KEYS = new Set([
  "paperclipTaskMarkdown",
  "paperclipTaskMarkdownCompact",
  "paperclipTaskMarkdownAssignment",
  "paperclipTaskMarkdownAssignmentCompact",
  "paperclipTaskAssignment",
  "paperclipTaskAssignmentCompact",
  "paperclipFreshSessionHandoffMarkdown",
  "paperclipContinuationSummary",
  "paperclipWakeComment",
]);

/** Delivery receipts that queries match on as a whole; kept verbatim. */
const PRESERVED_CONTEXT_KEYS = new Set([
  "firstTurnQueuedInput",
  "executionRetryAccounting",
  "wakeCommentIds",
  "queuedCommentSourceWakeIds",
]);

export const RUN_PAYLOAD_RETENTION_MARKER = "paperclipRunPayloadRetention";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const OMIT = Symbol("omit");

function skeleton(value: unknown, depth: number): Json | typeof OMIT {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value as Json;
  if (typeof value === "string") return value.length <= SHORT_STRING_CHARS ? value : OMIT;
  if (depth <= 0 || typeof value !== "object") return OMIT;
  if (Array.isArray(value)) {
    const out: Json[] = [];
    for (const entry of value) {
      const reduced = skeleton(entry, depth - 1);
      if (reduced !== OMIT) out.push(reduced);
    }
    return out;
  }
  const out: Record<string, Json> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const reduced = skeleton(entry, depth - 1);
    if (reduced !== OMIT) out[key] = reduced;
  }
  return out;
}

/**
 * Reduce a run's context snapshot to what is read after the run settles.
 * Small values are kept unchanged. A large value keeps its short scalars,
 * including every ID, nested to a fixed depth, so JSON-path lookups such as
 * `paperclipWake.messages[*].id` and `paperclipEnvironment.driver` still match.
 * Returns the input unchanged (same reference) when there is nothing to remove.
 */
export function slimRunContextSnapshot(
  snapshot: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return snapshot;
  const out: Record<string, unknown> = {};
  let changed = false;
  for (const [key, value] of Object.entries(snapshot)) {
    if (DROPPED_CONTEXT_KEYS.has(key)) { changed = true; continue; }
    if (PRESERVED_CONTEXT_KEYS.has(key) || key === RUN_PAYLOAD_RETENTION_MARKER) { out[key] = value; continue; }
    const serialized = JSON.stringify(value);
    if (serialized === undefined || serialized.length <= LARGE_CONTEXT_VALUE_CHARS) { out[key] = value; continue; }
    const reduced = skeleton(value, CONTEXT_SKELETON_DEPTH);
    changed = true;
    if (reduced !== OMIT) out[key] = reduced;
  }
  return changed ? out : snapshot;
}

export function slimRunExcerpt(excerpt: string | null): string | null {
  if (excerpt === null || excerpt.length <= EXCERPT_TAIL_CHARS) return excerpt;
  return excerpt.slice(-EXCERPT_TAIL_CHARS);
}

export function slimRunResultJson(
  result: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  if (!("stdout" in result) && !("stderr" in result)) return result;
  const { stdout: _stdout, stderr: _stderr, ...rest } = result;
  return rest;
}

type PayloadRow = {
  contextSnapshot: Record<string, unknown> | null;
  stdoutExcerpt: string | null;
  stderrExcerpt: string | null;
  resultJson: Record<string, unknown> | null;
};

/**
 * The slimmed columns, or null when there is nothing to write. A slimmed
 * snapshot always carries the retention marker, so it is not picked again.
 */
export function slimRunPayload(row: PayloadRow, now: Date): PayloadRow | null {
  const contextSnapshot = slimRunContextSnapshot(row.contextSnapshot);
  const stdoutExcerpt = slimRunExcerpt(row.stdoutExcerpt);
  const stderrExcerpt = slimRunExcerpt(row.stderrExcerpt);
  const resultJson = slimRunResultJson(row.resultJson);
  const isObject = !!contextSnapshot && typeof contextSnapshot === "object" && !Array.isArray(contextSnapshot);
  const needsMarker = isObject && !(RUN_PAYLOAD_RETENTION_MARKER in contextSnapshot!);
  if (!needsMarker && contextSnapshot === row.contextSnapshot && stdoutExcerpt === row.stdoutExcerpt
    && stderrExcerpt === row.stderrExcerpt && resultJson === row.resultJson) return null;
  return {
    contextSnapshot: needsMarker
      ? { ...contextSnapshot, [RUN_PAYLOAD_RETENTION_MARKER]: { version: 1, slimmedAt: now.toISOString() } }
      : contextSnapshot,
    stdoutExcerpt,
    stderrExcerpt,
    resultJson,
  };
}

const terminalStatusesSql = sql.join(TERMINAL_STATUSES.map(status => sql`${status}`), sql`, `);
const closedIssueStatusesSql = sql.join(CLOSED_ISSUE_STATUSES.map(status => sql`${status}`), sql`, `);

/**
 * Rows still holding a large payload. `pg_column_size` reads the stored size
 * from the TOAST pointer without decompressing the value. An excerpt is picked
 * only when it is stored larger than its kept tail can be (4 bytes a
 * character), so trimming always shrinks it. A snapshot is picked until it
 * carries the retention marker, which every slimmed row gets, so a row that
 * stays large after slimming is not read again.
 */
const largePayloadSql = sql`(
  coalesce(pg_column_size(${heartbeatRuns.stdoutExcerpt}), 0) > ${EXCERPT_PICK_BYTES}
  or coalesce(pg_column_size(${heartbeatRuns.stderrExcerpt}), 0) > ${EXCERPT_PICK_BYTES}
  or (coalesce(pg_column_size(${heartbeatRuns.contextSnapshot}), 0) > ${LARGE_SNAPSHOT_BYTES}
    and jsonb_typeof(${heartbeatRuns.contextSnapshot}) = 'object'
    and not ${heartbeatRuns.contextSnapshot} ? ${RUN_PAYLOAD_RETENTION_MARKER}))`;

/** A resumed session reads the latest earlier run of its agent and issue. */
const supersededSql = sql`(
  exists (select 1 from ${heartbeatRuns} newer
    where newer.company_id = ${heartbeatRuns.companyId}
      and newer.agent_id = ${heartbeatRuns.agentId}
      and newer.created_at > ${heartbeatRuns.createdAt}
      and ((${heartbeatRuns.issueId} is null and newer.issue_id is null)
        or newer.issue_id = ${heartbeatRuns.issueId}))
  or exists (select 1 from ${issues} closed_issue
    where closed_issue.id = ${heartbeatRuns.issueId}
      and closed_issue.status in (${closedIssueStatusesSql})))`;

export type HeartbeatRunRetentionCursor = { createdAt: Date; id: string };
export type HeartbeatRunRetentionResult = {
  checked: number;
  slimmed: number;
  skipped: number;
  /** Where the next sweep resumes; null once a pass has reached the end. */
  cursor: HeartbeatRunRetentionCursor | null;
};

export function heartbeatRunRetentionService(db: Db, options: { retentionDays: number }) {
  const windowMs = options.retentionDays * 24 * 60 * 60 * 1000;

  async function pruneBatch(now: Date, after: HeartbeatRunRetentionCursor | null) {
    const cutoff = new Date(now.getTime() - windowMs);
    const rows = await db.select({
      id: heartbeatRuns.id,
      createdAt: heartbeatRuns.createdAt,
      version: sql<string>`${heartbeatRuns}.xmin::text`,
      contextSnapshot: heartbeatRuns.contextSnapshot,
      stdoutExcerpt: heartbeatRuns.stdoutExcerpt,
      stderrExcerpt: heartbeatRuns.stderrExcerpt,
      resultJson: heartbeatRuns.resultJson,
    }).from(heartbeatRuns)
      .where(sql`${heartbeatRuns.status} in (${terminalStatusesSql})
        and ${heartbeatRuns.finishedAt} is not null
        and ${heartbeatRuns.finishedAt} < ${cutoff.toISOString()}::timestamptz
        and ${largePayloadSql} and ${supersededSql}${after
          ? sql` and (${heartbeatRuns.createdAt}, ${heartbeatRuns.id}) > (${after.createdAt.toISOString()}::timestamptz, ${after.id}::uuid)`
          : sql``}`)
      .orderBy(heartbeatRuns.createdAt, heartbeatRuns.id)
      .limit(BATCH_SIZE);
    let slimmed = 0, skipped = 0;
    for (const row of rows) {
      const next = slimRunPayload(row, now);
      if (!next) { skipped++; continue; }
      const updated = await db.update(heartbeatRuns).set(next)
        .where(sql`${heartbeatRuns.id} = ${row.id} and ${heartbeatRuns}.xmin::text = ${row.version}
          and ${heartbeatRuns.status} in (${terminalStatusesSql})`)
        .returning({ id: heartbeatRuns.id });
      if (updated.length > 0) slimmed++; else skipped++;
    }
    const last = rows.at(-1);
    return {
      checked: rows.length, slimmed, skipped,
      cursor: rows.length === BATCH_SIZE && last ? { createdAt: last.createdAt, id: last.id } : null,
    };
  }

  /**
   * A bounded pass over eligible runs, oldest first, resuming at `cursor`.
   * Rows that stay large after slimming, or that changed while being slimmed,
   * are passed over and seen again on the next pass, so a pass always ends.
   */
  async function sweep(
    now = new Date(),
    cursor: HeartbeatRunRetentionCursor | null = null,
    signal?: AbortSignal,
  ): Promise<HeartbeatRunRetentionResult> {
    const total: HeartbeatRunRetentionResult = { checked: 0, slimmed: 0, skipped: 0, cursor };
    for (let batch = 0; batch < MAX_BATCHES_PER_SWEEP && !signal?.aborted; batch++) {
      const result = await pruneBatch(now, total.cursor);
      total.checked += result.checked;
      total.slimmed += result.slimmed;
      total.skipped += result.skipped;
      total.cursor = result.cursor;
      if (!total.cursor) break;
    }
    if (total.slimmed > 0 || total.skipped > 0) {
      logger.info({ checked: total.checked, slimmed: total.slimmed, skipped: total.skipped,
        retentionDays: options.retentionDays }, "heartbeat run payload retention");
    }
    return total;
  }

  return { sweep, retentionDays: options.retentionDays };
}

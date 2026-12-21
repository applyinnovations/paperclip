import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issues, routines } from "@paperclipai/db";
import {
  issueUnblockWakeTargetSchema,
  type IssueUnblockWakeTarget,
  type IssueUnblockWakeTargetKind,
} from "@paperclipai/shared";

/**
 * Wake targets of a blocked issue's `unblockDescriptor`.
 *
 * A blocked issue whose descriptor names a concrete external event (a GitHub
 * issue or pull request, an active routine, or a future monitor time) is a
 * durable wait. A descriptor that only says what to do in prose ("sweep
 * follow-ups") names nothing that will ever wake its owner.
 *
 * The reference patterns below use only syntax that JavaScript regular
 * expressions and PostgreSQL advanced regular expressions read the same way,
 * so the metrics query can apply exactly the same recognition in SQL. Match
 * them case-insensitively (`i` flag in JavaScript, `~*` in PostgreSQL).
 */
export const UNBLOCK_GITHUB_URL_PATTERN =
  "https?://(www\\.)?github\\.com/([A-Za-z0-9][A-Za-z0-9_.-]*)/([A-Za-z0-9_.-]+)/(issues|pull)/([1-9][0-9]*)";
/** `owner/repo#N`, not preceded by a path or word character. */
export const UNBLOCK_QUALIFIED_REF_PATTERN =
  "(^|[^A-Za-z0-9_./-])([A-Za-z0-9][A-Za-z0-9_.-]*)/([A-Za-z0-9_.-]+)#([1-9][0-9]*)";
/** `repo#N`; only a reference when the text also mentions GitHub or a provider. */
export const UNBLOCK_SHORT_REF_PATTERN =
  "(^|[^A-Za-z0-9_./-])([A-Za-z][A-Za-z0-9_.-]*)#([1-9][0-9]*)";
export const UNBLOCK_SHORT_REF_CONTEXT_PATTERN =
  "(github|provider|upstream|pull request|(^|[^A-Za-z0-9])pr($|[^A-Za-z0-9]))";
const PULL_REQUEST_CONTEXT_PATTERN = "(pull request|(^|[^A-Za-z0-9])pr($|[^A-Za-z0-9]))";

/** Canonical UTC ISO time as the validator stores it; sorts as text. */
export const UNBLOCK_MONITOR_ISO_PATTERN =
  "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$";

const githubUrlRe = new RegExp(UNBLOCK_GITHUB_URL_PATTERN, "i");
const qualifiedRefRe = new RegExp(UNBLOCK_QUALIFIED_REF_PATTERN, "i");
const shortRefRe = new RegExp(UNBLOCK_SHORT_REF_PATTERN, "i");
const shortRefContextRe = new RegExp(UNBLOCK_SHORT_REF_CONTEXT_PATTERN, "i");
const pullRequestContextRe = new RegExp(PULL_REQUEST_CONTEXT_PATTERN, "i");

export type ResolvedUnblockWakeTarget = {
  target: IssueUnblockWakeTarget;
  /** `structured`: `unblockDescriptor.wakeTarget`; `parsed`: found in `action`. */
  source: "structured" | "parsed";
};

/** A GitHub issue or pull request named in descriptor prose, or null. */
export function parseUnblockWakeTargetFromAction(action: unknown): IssueUnblockWakeTarget | null {
  if (typeof action !== "string" || action.trim().length === 0) return null;
  const url = githubUrlRe.exec(action);
  if (url) {
    const repository = `${url[2]}/${url[3]}`;
    const number = Number(url[5]);
    const href = url[0];
    return url[4]!.toLowerCase() === "pull"
      ? { kind: "github_pr", repository, number, url: href }
      : { kind: "github_issue", repository, number, url: href };
  }
  const kind = pullRequestContextRe.test(action) ? "github_pr" : "github_issue";
  const qualified = qualifiedRefRe.exec(action);
  if (qualified) {
    return { kind, repository: `${qualified[2]}/${qualified[3]}`, number: Number(qualified[4]) };
  }
  if (!shortRefContextRe.test(action)) return null;
  const short = shortRefRe.exec(action);
  if (short) return { kind, repository: short[2]!, number: Number(short[3]) };
  return null;
}

/** The descriptor's structured wake target when it is syntactically valid. */
export function structuredUnblockWakeTarget(descriptor: unknown): IssueUnblockWakeTarget | null {
  if (!descriptor || typeof descriptor !== "object") return null;
  const raw = (descriptor as { wakeTarget?: unknown }).wakeTarget;
  if (raw === undefined || raw === null) return null;
  const parsed = issueUnblockWakeTargetSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The GitHub issue/PR named in the descriptor's `action` prose, or null. */
export function parsedUnblockWakeTarget(issue: { unblockDescriptor?: unknown }): ResolvedUnblockWakeTarget | null {
  const descriptor = issue.unblockDescriptor;
  if (!descriptor || typeof descriptor !== "object") return null;
  const parsed = parseUnblockWakeTargetFromAction((descriptor as { action?: unknown }).action);
  return parsed ? { target: parsed, source: "parsed" } : null;
}

/**
 * The concrete wake target a blocked issue's `unblockDescriptor` names, or
 * null for prose-only waits. A valid structured target wins; otherwise (none,
 * malformed, or a monitor time already past) a GitHub issue/PR named in the
 * `action` prose counts. A `routine` target is returned syntactically:
 * callers that can read the database confirm it with `isActiveCompanyRoutine`
 * and fall back to `parsedUnblockWakeTarget` when it is not active.
 */
export function resolveUnblockWakeTarget(
  issue: { unblockDescriptor?: unknown },
  now: Date = new Date(),
): ResolvedUnblockWakeTarget | null {
  const structured = structuredUnblockWakeTarget(issue.unblockDescriptor);
  if (structured && (structured.kind !== "monitor" || new Date(structured.nextCheckAt).getTime() > now.getTime())) {
    return { target: structured, source: "structured" };
  }
  return parsedUnblockWakeTarget(issue);
}

export async function isActiveCompanyRoutine(db: Db, companyId: string, routineId: string) {
  const [row] = await db
    .select({ id: routines.id })
    .from(routines)
    .where(and(eq(routines.companyId, companyId), eq(routines.id, routineId), eq(routines.status, "active")))
    .limit(1);
  return Boolean(row);
}

/**
 * A wake target that is durable right now: GitHub targets and future monitors
 * as resolved, routines only while active in the issue's company.
 */
export async function resolveDurableUnblockWakeTarget(
  db: Db,
  issue: { companyId: string; unblockDescriptor?: unknown },
  now: Date = new Date(),
): Promise<ResolvedUnblockWakeTarget | null> {
  const resolved = resolveUnblockWakeTarget(issue, now);
  if (resolved?.target.kind !== "routine") return resolved;
  return (await isActiveCompanyRoutine(db, issue.companyId, resolved.target.routineId))
    ? resolved
    : parsedUnblockWakeTarget(issue);
}

/** Reason recorded when a wake target makes a wait durable. */
export function unblockWakeTargetDurableReason(kind: IssueUnblockWakeTargetKind) {
  return kind === "routine" ? "routine_handoff" : kind === "monitor" ? "monitor" : "external_wake_target";
}

type BlockedRootWakeTargetInput = {
  id: string;
  unblockDescriptor?: unknown;
  monitorNextCheckAt?: Date | string | null;
};

/**
 * Wake target kind per blocked root, for blocker attention diagnostics. Reads
 * the descriptor and monitor of roots whose rows did not carry them, and
 * confirms routine targets are active, in two bounded batch queries.
 */
export async function readBlockedRootWakeTargetKinds(
  db: Db,
  companyId: string,
  roots: BlockedRootWakeTargetInput[],
  now: Date = new Date(),
): Promise<Map<string, IssueUnblockWakeTargetKind | null>> {
  const out = new Map<string, IssueUnblockWakeTargetKind | null>();
  if (roots.length === 0) return out;
  const missing = roots
    .filter((root) => !("unblockDescriptor" in root) || !("monitorNextCheckAt" in root))
    .map((root) => root.id);
  const loaded = new Map<string, BlockedRootWakeTargetInput>();
  if (missing.length > 0) {
    const rows = await db
      .select({ id: issues.id, unblockDescriptor: issues.unblockDescriptor, monitorNextCheckAt: issues.monitorNextCheckAt })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), inArray(issues.id, missing)));
    for (const row of rows) loaded.set(row.id, row);
  }
  const resolvedByRoot = new Map<string, {
    source: BlockedRootWakeTargetInput;
    resolved: ResolvedUnblockWakeTarget | null;
    monitorDue: boolean;
  }>();
  for (const root of roots) {
    const source = loaded.get(root.id) ?? root;
    const monitorAt = source.monitorNextCheckAt ? new Date(source.monitorNextCheckAt) : null;
    resolvedByRoot.set(root.id, {
      source,
      resolved: resolveUnblockWakeTarget(source, now),
      monitorDue: Boolean(monitorAt && monitorAt.getTime() > now.getTime()),
    });
  }
  const routineIds = [...new Set([...resolvedByRoot.values()].flatMap(({ resolved }) =>
    resolved?.target.kind === "routine" ? [resolved.target.routineId] : []))];
  const activeRoutineIds = new Set<string>();
  if (routineIds.length > 0) {
    const rows = await db
      .select({ id: routines.id })
      .from(routines)
      .where(and(eq(routines.companyId, companyId), inArray(routines.id, routineIds), eq(routines.status, "active")));
    for (const row of rows) activeRoutineIds.add(row.id);
  }
  for (const [rootId, { source, resolved, monitorDue }] of resolvedByRoot) {
    const target = resolved?.target.kind === "routine" && !activeRoutineIds.has(resolved.target.routineId)
      ? parsedUnblockWakeTarget(source)?.target
      : resolved?.target;
    out.set(rootId, target ? target.kind : monitorDue ? "monitor" : null);
  }
  return out;
}

/**
 * A blocked root's own live path: a future monitor, or a running or scheduled
 * retry run for it. A queued wake alone does not prove work started on it.
 * Columns are of the root's `issues` row.
 */
export function liveBlockedRootCondition(root: { id: SQL; companyId: SQL; executionRunId: SQL; monitorNextCheckAt: SQL }): SQL {
  return sql`(${root.monitorNextCheckAt} > now() or exists (
      select 1 from heartbeat_runs h
      where h.company_id = ${root.companyId}
        and (h.status = 'running' or (h.status = 'scheduled_retry' and h.scheduled_retry_at is not null))
        and (h.id = ${root.executionRunId} or h.issue_id = ${root.id} or h.native_issue_id = ${root.id}
          or coalesce(h.context_snapshot->>'issueId', h.context_snapshot->>'taskId') = ${root.id}::text)
    ))`;
}

/** A queued wake alone does not prove work started on a blocked root. */
export async function liveBlockedRootIds(db: Db, companyId: string, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const rows = await db.select({ id: issues.id }).from(issues).where(and(
    eq(issues.companyId, companyId), inArray(issues.id, ids),
    liveBlockedRootCondition({ id: sql`${issues.id}`, companyId: sql`${issues.companyId}`,
      executionRunId: sql`${issues.executionRunId}`, monitorNextCheckAt: sql`${issues.monitorNextCheckAt}` }),
  ));
  return new Set(rows.map(row => row.id));
}

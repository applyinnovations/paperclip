/**
 * Comment-backed plugin wakes on dependency-blocked issues.
 *
 * A plugin that mirrors an external comment onto an issue (for example the
 * GitHub plugin relaying a PR comment) must be able to wake the assignee even
 * while the issue waits on unresolved blockers, the same way a human comment
 * does. The wake runs as a bounded dependency-blocked interaction: the
 * blockers stay in place and the issue is not checked out of `blocked`.
 *
 * Both checks fail closed. A comment qualifies only when it is a live
 * (not deleted) comment on the same company and issue and was not written by
 * the issue's current assignee, so an agent cannot wake itself past its own
 * blockers. The run-time check also requires the wake to have been created by
 * the host for a plugin (`requestedByActorType === "system"`) or to be a
 * server-created retry of such a run, so another caller cannot forge
 * `pluginCommentWake`.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { issueComments, issues, type Db } from "@paperclipai/db";
import { isUuidShaped } from "../lib/uuid-shape.js";
// The domain file, not the module index: the run-dispatch Postgres adapter
// reaches this verifier through blocker-stall-wakeups.
import { deriveCommentId, extractWakeCommentIds } from "../modules/run-dispatch/domain/wake-context.js";

/** Context flag the host sets on a plugin wake backed by verified comments. */
export const PLUGIN_COMMENT_WAKE_KEY = "pluginCommentWake";

/** Upper bound on comment ids a single plugin wake may carry. */
export const MAX_PLUGIN_WAKE_COMMENT_IDS = 25;

/** Deduplicated, order-preserving, bounded list of the requested comment ids. */
export function normalizePluginWakeCommentIds(params: {
  commentId?: string | null;
  commentIds?: readonly unknown[] | null;
}): string[] {
  const out: string[] = [];
  const add = (value: unknown) => {
    if (typeof value !== "string") return;
    const id = value.trim();
    if (id.length === 0 || out.includes(id)) return;
    out.push(id);
  };
  for (const value of Array.isArray(params.commentIds) ? params.commentIds : []) add(value);
  add(params.commentId);
  return out.slice(0, MAX_PLUGIN_WAKE_COMMENT_IDS);
}

/**
 * The requested ids, in request order, that are live comments on
 * `(companyId, issueId)` not written by `assigneeAgentId`.
 */
export async function listVerifiedWakeCommentIds(
  db: Pick<Db, "select">,
  input: { companyId: string; issueId: string; assigneeAgentId: string | null; commentIds: readonly string[] },
): Promise<string[]> {
  const candidates = input.commentIds.filter((id) => isUuidShaped(id)).slice(0, MAX_PLUGIN_WAKE_COMMENT_IDS);
  if (candidates.length === 0) return [];
  const rows = await db
    .select({ id: issueComments.id, authorAgentId: issueComments.authorAgentId })
    .from(issueComments)
    .where(and(
      eq(issueComments.companyId, input.companyId),
      eq(issueComments.issueId, input.issueId),
      inArray(issueComments.id, candidates),
      isNull(issueComments.deletedAt),
    ));
  const verified = new Set(rows
    .filter((row) => !(row.authorAgentId !== null && row.authorAgentId === input.assigneeAgentId))
    .map((row) => row.id));
  return candidates.filter((id) => verified.has(id));
}

/**
 * Whether a run may proceed past its issue's unresolved blockers because the
 * host verified it as a comment-backed plugin wake.
 */
export async function verifyPluginCommentWake(db: Db, input: {
  companyId: string;
  issueId: string;
  contextSnapshot: Record<string, unknown> | null | undefined;
  requestedByActorType: string | null | undefined;
}): Promise<boolean> {
  const context = input.contextSnapshot;
  if (!context || context[PLUGIN_COMMENT_WAKE_KEY] !== true) return false;
  if (typeof context.pluginId !== "string" || context.pluginId.length === 0) return false;
  // A resource wait replaces the run with a server-created retry that keeps
  // the context but not the wake request.
  const serverRetry = typeof context.retryOfRunId === "string" && context.retryOfRunId.length > 0;
  if (!serverRetry && input.requestedByActorType !== "system") return false;
  const extracted = extractWakeCommentIds(context);
  const fallback = deriveCommentId(context);
  const commentIds = extracted.length > 0 ? extracted : fallback ? [fallback] : [];
  if (commentIds.length === 0) return false;
  const [issue] = await db
    .select({ assigneeAgentId: issues.assigneeAgentId })
    .from(issues)
    .where(and(eq(issues.companyId, input.companyId), eq(issues.id, input.issueId)))
    .limit(1);
  if (!issue) return false;
  const verified = await listVerifiedWakeCommentIds(db, {
    companyId: input.companyId,
    issueId: input.issueId,
    assigneeAgentId: issue.assigneeAgentId,
    commentIds,
  });
  return verified.length > 0;
}

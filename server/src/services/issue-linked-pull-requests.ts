import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueComments, issueExecutionDecisions, issueWorkProducts } from "@paperclipai/db";
import { REVIEWED_TARGET_NO_PR, parseReviewedTarget } from "@paperclipai/shared";
import { extractLinkedPullRequestUrls } from "./reviewed-target-no-pr.js";

/**
 * Every pull request linked to an issue: its `pull_request` work products and
 * any GitHub PR reference (matched case-insensitively) in its description,
 * comments (deleted ones included), recorded execution decisions and the
 * pending comment. Fail-closed by design:
 * anything that looks like a PR counts, so a `Reviewed-Target: no-pr`
 * attestation is only accepted on an issue with nothing PR-shaped attached.
 */
export async function findIssueLinkedPullRequests(
  db: Pick<Db, "select">,
  input: {
    companyId: string;
    issueId: string;
    description?: string | null;
    pendingComment?: string | null;
  },
): Promise<string[]> {
  const [workProducts, comments, decisions] = await Promise.all([
    db
      .select({ id: issueWorkProducts.id, url: issueWorkProducts.url })
      .from(issueWorkProducts)
      .where(
        and(
          eq(issueWorkProducts.companyId, input.companyId),
          eq(issueWorkProducts.issueId, input.issueId),
          eq(issueWorkProducts.type, "pull_request"),
        ),
      ),
    db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(and(eq(issueComments.companyId, input.companyId), eq(issueComments.issueId, input.issueId))),
    db
      .select({ body: issueExecutionDecisions.body })
      .from(issueExecutionDecisions)
      .where(
        and(
          eq(issueExecutionDecisions.companyId, input.companyId),
          eq(issueExecutionDecisions.issueId, input.issueId),
        ),
      ),
  ]);

  // Keyed case-insensitively so one PR linked in several places is listed once.
  const linked = new Map<string, string>();
  const add = (url: string) => {
    const key = url.replace(/\/+$/, "").toLowerCase();
    if (!linked.has(key)) linked.set(key, url);
  };
  for (const product of workProducts) {
    add(product.url?.trim() || `work-product:${product.id}`);
  }
  for (const url of extractLinkedPullRequestUrls([
    input.description,
    input.pendingComment,
    ...comments.map((row) => row.body),
    ...decisions.map((row) => row.body),
  ])) {
    add(url);
  }
  return [...linked.values()];
}

/**
 * The `linkedPullRequests` transition input for an approval comment: looked up
 * only when the comment carries `Reviewed-Target: no-pr`, otherwise undefined
 * (the transition never consults it then). `patchedDescription` is a
 * description set in the same request: both it and the stored one count, so
 * one request cannot drop a PR link while attesting `no-pr`.
 */
export async function linkedPullRequestsForNoPrAttestation(
  db: Pick<Db, "select">,
  issue: { companyId: string; id: string; description?: string | null },
  commentBody: string | null | undefined,
  patchedDescription?: unknown,
): Promise<string[] | undefined> {
  if (parseReviewedTarget(commentBody) !== REVIEWED_TARGET_NO_PR) return undefined;
  return findIssueLinkedPullRequests(db, {
    companyId: issue.companyId,
    issueId: issue.id,
    description: [issue.description, patchedDescription]
      .filter((text): text is string => typeof text === "string")
      .join("\n"),
    pendingComment: commentBody,
  });
}

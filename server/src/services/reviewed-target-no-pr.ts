import {
  REVIEWED_SHA_TRAILER_KEY,
  REVIEWED_TARGET_NO_PR,
  REVIEWED_TARGET_TRAILER_KEY,
  parseReviewedTarget,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";

/**
 * A `requireReviewedSha` review stage on an issue with no pull request
 * (APP-1750, APP-2025).
 *
 * Kept out of `issue-execution-policy.ts` so the upstream transition function
 * carries a single extra condition; everything about the waiver lives here and
 * in `issue-linked-pull-requests.ts` (the DB lookup).
 *
 * An issue with nothing PR-shaped attached (an RFC, a design document, an
 * operational task) has no commit to name, so the server waives the
 * `Reviewed-SHA` line once it has verified the issue has no linked pull
 * request. `Reviewed-Target: no-pr` is still accepted for compatibility but is
 * no longer needed.
 */

/** Appended to the stage's `reviewed_sha_required` message. */
export const REVIEWED_TARGET_NO_PR_HINT =
  "Issues with no linked pull request are approved without it; this issue has a linked or referenced pull request " +
  "(a pull request work product, or a GitHub pull request URL in its title, description, comments or decisions).";

const REVIEWED_TARGET_NO_PR_LINKED_MESSAGE =
  `\`${REVIEWED_TARGET_TRAILER_KEY}: ${REVIEWED_TARGET_NO_PR}\` was rejected because this issue has a linked pull request. ` +
  `Name the reviewed commit with a line \`${REVIEWED_SHA_TRAILER_KEY}: <sha>\` (the full 40-character lowercase ` +
  "hexadecimal head commit you reviewed), on a line of its own, in the same request as the approval.";

/**
 * Decide whether an approval without a valid `Reviewed-SHA` is waived because
 * the issue has no linked pull request.
 *
 * - The server verified an empty PR list: `true`, with or without a
 *   `Reviewed-Target: no-pr` line.
 * - Any linked PR, or the list was never checked (`undefined`), and no
 *   attestation: `false` (the caller raises its `reviewed_sha_required`).
 * - The same with a `Reviewed-Target: no-pr` attestation: throws 422
 *   `reviewed_sha_required` with
 *   `reason: "reviewed_target_no_pr_has_pull_request"`. Fail closed.
 */
export function waivesReviewedShaWithoutPullRequest(
  stage: { id: string; type: string },
  commentBody: string | null | undefined,
  linkedPullRequests: readonly string[] | undefined,
): boolean {
  if (linkedPullRequests && linkedPullRequests.length === 0) return true;
  if (parseReviewedTarget(commentBody) !== REVIEWED_TARGET_NO_PR) return false;
  throw unprocessable(REVIEWED_TARGET_NO_PR_LINKED_MESSAGE, {
    code: "reviewed_sha_required",
    reason: "reviewed_target_no_pr_has_pull_request",
    stageId: stage.id,
    stageType: stage.type,
    linkedPullRequests: linkedPullRequests ? [...linkedPullRequests] : null,
  });
}

/**
 * GitHub pull request references in free text, matched fail-closed: scheme
 * optional (`http`, `https` or none), host case-insensitive with an optional
 * `www.`, and `/pull/` or `/pulls/` in any case. A false positive only makes
 * the reviewer name a `Reviewed-SHA`; a false negative would let a PR-backed
 * issue pass without one.
 */
const GITHUB_PR_REF_RE =
  /(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pulls?\/(\d+)/gi;

/** Canonical `https://github.com/<owner>/<repo>/pull/<n>` URLs, deduplicated case-insensitively. */
export function extractLinkedPullRequestUrls(texts: ReadonlyArray<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(GITHUB_PR_REF_RE)) {
      const num = Number(match[3]);
      if (!Number.isSafeInteger(num) || num <= 0) continue;
      const url = `https://github.com/${match[1]}/${match[2]}/pull/${num}`;
      const key = url.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      urls.push(url);
    }
  }
  return urls;
}

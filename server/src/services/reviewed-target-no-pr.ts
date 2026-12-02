import {
  REVIEWED_SHA_TRAILER_KEY,
  REVIEWED_TARGET_NO_PR,
  REVIEWED_TARGET_TRAILER_KEY,
  parseReviewedTarget,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";

/**
 * `Reviewed-Target: no-pr` on a `requireReviewedSha` review stage (APP-1750).
 *
 * Kept out of `issue-execution-policy.ts` so the upstream transition function
 * carries a single extra condition; everything about the attestation lives
 * here and in `issue-linked-pull-requests.ts` (the DB lookup).
 */

/** Appended to the stage's `reviewed_sha_required` message. */
export const REVIEWED_TARGET_NO_PR_HINT =
  `If the issue has no pull request (an RFC, a diagnosis, an operational task), add a line ` +
  `\`${REVIEWED_TARGET_TRAILER_KEY}: ${REVIEWED_TARGET_NO_PR}\` instead; it is accepted only when the issue has no linked pull request.`;

const REVIEWED_TARGET_NO_PR_LINKED_MESSAGE =
  `\`${REVIEWED_TARGET_TRAILER_KEY}: ${REVIEWED_TARGET_NO_PR}\` was rejected because this issue has a linked pull request. ` +
  `Name the reviewed commit with a line \`${REVIEWED_SHA_TRAILER_KEY}: <sha>\` (the full 40-character lowercase ` +
  "hexadecimal head commit you reviewed), on a line of its own, in the same request as the approval.";

/**
 * Decide whether an approval without a valid `Reviewed-SHA` is covered by a
 * `Reviewed-Target: no-pr` attestation.
 *
 * - No attestation: `false` (the caller raises its `reviewed_sha_required`).
 * - Attestation and the server verified an empty PR list: `true`.
 * - Attestation and any linked PR, or the list was never checked
 *   (`undefined`): throws 422 `reviewed_sha_required` with
 *   `reason: "reviewed_target_no_pr_has_pull_request"`. Fail closed.
 */
export function acceptsReviewedTargetNoPr(
  stage: { id: string; type: string },
  commentBody: string | null | undefined,
  linkedPullRequests: readonly string[] | undefined,
): boolean {
  if (parseReviewedTarget(commentBody) !== REVIEWED_TARGET_NO_PR) return false;
  if (linkedPullRequests && linkedPullRequests.length === 0) return true;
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

/**
 * Reviewed-commit trailer for execution-policy decisions.
 *
 * A reviewer names the exact commit they reviewed by putting a line such as
 *
 *     Reviewed-SHA: 0123456789abcdef0123456789abcdef01234567
 *
 * in the body of their review-stage decision. The key is matched
 * case-insensitively; surrounding whitespace on the line and around the value
 * is ignored. The value must be a full 40-character lowercase hexadecimal Git
 * object id. When several such lines are present, the last one governs, so a
 * reviewer can correct an earlier line; if that last line's value is not a
 * valid SHA the decision names no reviewed commit.
 *
 * One decision can approve several commits at once, for example one pull
 * request in each of two repositories that the issue changes. Each line names
 * one commit; `parseReviewedShas` returns all of them.
 */

export const REVIEWED_SHA_TRAILER_KEY = "Reviewed-SHA";

const REVIEWED_SHA_LINE_RE = /^\s*reviewed-sha\s*:(.*)$/i;
const FULL_LOWERCASE_SHA_RE = /^[0-9a-f]{40}$/;

/** Return the commit a decision body says was reviewed, or `null`. */
export function parseReviewedSha(body: string | null | undefined): string | null {
  if (!body) return null;
  let last: string | null = null;
  for (const line of body.split(/\r\n|\r|\n/)) {
    const match = REVIEWED_SHA_LINE_RE.exec(line);
    if (match) last = match[1]!.trim();
  }
  return last !== null && FULL_LOWERCASE_SHA_RE.test(last) ? last : null;
}

/**
 * Return every commit a decision body says was reviewed, in order and without
 * duplicates: the valid value of each `Reviewed-SHA:` line. Lines whose value
 * is not a full lowercase SHA are skipped. Empty when `parseReviewedSha`
 * returns `null` (no line, or the last line is not a valid SHA), so a decision
 * names commits only when its governing line is valid; otherwise the last
 * element is `parseReviewedSha(body)`.
 */
export function parseReviewedShas(body: string | null | undefined): string[] {
  const last = parseReviewedSha(body);
  if (last === null || !body) return [];
  const shas: string[] = [];
  for (const line of body.split(/\r\n|\r|\n/)) {
    const match = REVIEWED_SHA_LINE_RE.exec(line);
    if (!match) continue;
    const value = match[1]!.trim();
    if (FULL_LOWERCASE_SHA_RE.test(value) && value !== last && !shas.includes(value)) shas.push(value);
  }
  shas.push(last);
  return shas;
}

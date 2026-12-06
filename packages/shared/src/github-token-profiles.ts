import { z } from "zod";

/**
 * The GitHub access an agent's brokered GitHub App installation token carries.
 *
 * Stored on the agent as `permissions.githubTokenProfile`, so it travels with
 * `.paperclip.yaml` import/export and only the board or the CEO can change it.
 *
 * - `write` (default): the full installation token.
 * - `review`: read code, post pull request reviews and comments. GitHub refuses
 *   `git push`, branch writes and merges with 403.
 * - `read-only`: read code and pull requests, comment on issues.
 */
export const GITHUB_TOKEN_PROFILES = ["write", "review", "read-only"] as const;
export type GitHubTokenProfile = (typeof GITHUB_TOKEN_PROFILES)[number];
export const DEFAULT_GITHUB_TOKEN_PROFILE: GitHubTokenProfile = "write";
export const githubTokenProfileSchema = z.enum(GITHUB_TOKEN_PROFILES);

/**
 * The `permissions` sent to `POST /app/installations/{id}/access_tokens` for each
 * down-scoped profile. `write` sends none, so the token keeps every permission the
 * installation has. The App installation must grant every permission listed here,
 * or GitHub refuses to mint the token.
 */
export const GITHUB_TOKEN_PROFILE_PERMISSIONS = {
  review: {
    contents: "read",
    metadata: "read",
    pull_requests: "write",
    issues: "write",
    checks: "read",
    statuses: "read",
  },
  "read-only": {
    contents: "read",
    metadata: "read",
    pull_requests: "read",
    issues: "write",
    checks: "read",
    statuses: "read",
  },
} as const satisfies Record<Exclude<GitHubTokenProfile, "write">, Record<string, "read" | "write">>;

/**
 * The profile recorded on an agent's permissions. A missing value is `write`;
 * a value that is present but unrecognised fails closed to `read-only`.
 */
export function githubTokenProfileFromPermissions(permissions: unknown): GitHubTokenProfile {
  if (typeof permissions !== "object" || permissions === null || Array.isArray(permissions)) {
    return DEFAULT_GITHUB_TOKEN_PROFILE;
  }
  const value = (permissions as Record<string, unknown>).githubTokenProfile;
  if (value === undefined || value === null) return DEFAULT_GITHUB_TOKEN_PROFILE;
  const parsed = githubTokenProfileSchema.safeParse(value);
  return parsed.success ? parsed.data : "read-only";
}

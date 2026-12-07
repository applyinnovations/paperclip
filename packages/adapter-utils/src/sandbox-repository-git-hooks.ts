// Fork seam (APP-1603): enable each staged repository's own committed Git hooks
// (`.githooks`) in a sandbox workspace, so the checks a repository runs at
// commit time (formatters, secret guards) run for agents too instead of
// surfacing first in CI. `prepareSandboxManagedRuntime` calls
// `repositoryGitHooksPostUploadCommand` once and appends the result to the
// workspace `syncIn` post-upload commands; everything else lives here.
//
// The git extract replaces every `.git` on each staging, so the command runs
// after each one. The setting stays in the sandbox: `.git` is excluded from the
// copy-back and history returns as a bundle, so host-side Git never reads it.
import { lstat } from "node:fs/promises";
import path from "node:path";

/** The directory a repository keeps its own committed Git hooks in. */
export const REPOSITORY_GIT_HOOKS_DIR = ".githooks";

/** A staged repository and the repositories nested in it (a structural `GitWorkspaceSnapshot` repository). */
export interface RepositoryGitHooksNode {
  path: string;
  snapshot: { repositories?: readonly RepositoryGitHooksNode[] | null };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/**
 * For every given sandbox repository directory that carries a real `.githooks`
 * directory with nothing setting `core.hooksPath` locally, point
 * `core.hooksPath` there. Best effort: each directory runs in its own subshell
 * and the command always exits 0, so a directory without Git or without hooks
 * is unaffected, one failure never skips the others, and staging never fails
 * because of it.
 */
export function buildEnableRepositoryGitHooksCommand(remoteDirs: string | readonly string[]): string {
  const hooks = shellQuote(REPOSITORY_GIT_HOOKS_DIR);
  const dirs = typeof remoteDirs === "string" ? [remoteDirs] : remoteDirs;
  return dirs.map((dir) => `(cd ${shellQuote(dir)} && ` +
    `if [ -d ${hooks} ] && [ ! -L ${hooks} ] && [ -e .git ] && ` +
    `! git config --local --get core.hooksPath >/dev/null 2>&1; then ` +
    `git config --local core.hooksPath ${hooks}; fi); `).join("") + "true";
}

/** Relative paths of every managed repository, nested ones included. */
export function listRepositoryRelativeDirs(children: readonly RepositoryGitHooksNode[], prefix = ""): string[] {
  return children.flatMap((repo) => {
    const relative = prefix ? `${prefix}/${repo.path}` : repo.path;
    return [relative, ...listRepositoryRelativeDirs(repo.snapshot.repositories ?? [], relative)];
  });
}

async function hasHooksDirectory(dir: string): Promise<boolean> {
  const stats = await lstat(path.join(dir, REPOSITORY_GIT_HOOKS_DIR)).catch(() => null);
  return stats?.isDirectory() ?? false;
}

/**
 * The post-upload command enabling hooks in the staged workspace, or `null`
 * when no staged repository has a `.githooks` directory on the host (so a
 * workspace without hooks stages exactly as before). Candidates are the
 * workspace root when it is a Git snapshot, and every managed repository.
 * The sandbox-side command re-checks each directory, so a host-only
 * `.githooks` that was not staged is still ignored.
 */
export async function repositoryGitHooksPostUploadCommand(input: {
  workspaceLocalDir: string;
  workspaceRemoteDir: string;
  rootIsRepository: boolean;
  repositories: readonly RepositoryGitHooksNode[];
}): Promise<{ command: string } | null> {
  const candidates = [...(input.rootIsRepository ? [""] : []), ...listRepositoryRelativeDirs(input.repositories)];
  const withHooks: string[] = [];
  for (const relative of candidates) {
    if (await hasHooksDirectory(path.join(input.workspaceLocalDir, relative))) {
      withHooks.push(relative ? path.posix.join(input.workspaceRemoteDir, relative) : input.workspaceRemoteDir);
    }
  }
  return withHooks.length ? { command: buildEnableRepositoryGitHooksCommand(withHooks) } : null;
}

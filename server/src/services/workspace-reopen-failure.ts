// How a failed reopen of an archived execution workspace is reported: which
// message the board sees, and the step and kind in the run's setup error.
import { GitCacheRestorationFailure, type GitCacheRestorationStep, type WorkspaceRestorationFailureKind } from "./git-workspace-restoration.js";

export const WORKSPACE_REBUILD_FAILED_MESSAGE = "Failed to rebuild the execution workspace";

// A Record keyed by the union, so the compiler rejects a step added upstream
// that is missing here.
const GIT_CACHE_RESTORATION_STEPS: Record<GitCacheRestorationStep, true> = {
  recipe: true, trash_recovery: true, source_check: true, source_materialize: true, source_verify: true,
  restore_point: true, saved_commit: true, workspace_contents: true,
};

export function isGitCacheRestorationStep(step: string): step is GitCacheRestorationStep {
  return Object.prototype.hasOwnProperty.call(GIT_CACHE_RESTORATION_STEPS, step);
}

type ReopenDiagnostic = { step: string; kind: WorkspaceRestorationFailureKind };

// The git-restore message tells the board to check repository access, so it is
// reserved for failures in restoring the saved commit. Any other rebuild
// failure on a workspace that happens to have a restoration recipe (a provision
// command, a lock, the publish write) gets the generic message; its step and
// kind travel in the diagnostic.
export function workspaceReopenFailureMessage(diagnostic: ReopenDiagnostic | null, error: unknown, restoration: boolean): string {
  const gitRestoreFailure = error instanceof GitCacheRestorationFailure
    || (diagnostic !== null && isGitCacheRestorationStep(diagnostic.step));
  return restoration && gitRestoreFailure ? new GitCacheRestorationFailure().message : WORKSPACE_REBUILD_FAILED_MESSAGE;
}

/**
 * The run could not reopen its archived workspace. The message names the failed
 * step and kind so the run's setup error says where the rebuild stopped, not
 * only the user-facing summary.
 */
export class ExecutionWorkspaceReopenFailure<D extends ReopenDiagnostic = ReopenDiagnostic> extends Error {
  readonly diagnostic: D | null;

  constructor(message: string, diagnostic: D | null) {
    super(diagnostic ? `${message} (step: ${diagnostic.step}, kind: ${diagnostic.kind})` : message);
    this.name = "ExecutionWorkspaceReopenFailure";
    this.diagnostic = diagnostic;
  }
}

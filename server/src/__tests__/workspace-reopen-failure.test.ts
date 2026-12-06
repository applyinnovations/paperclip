import { describe, expect, it } from "vitest";
import { GitCacheRestorationFailure } from "../services/git-workspace-restoration.js";
import { workspaceReopenDiagnostic } from "../services/execution-workspaces.js";
import {
  ExecutionWorkspaceReopenFailure, isGitCacheRestorationStep, workspaceReopenFailureMessage,
} from "../services/workspace-reopen-failure.js";

const gitRestore = "The saved workspace commit could not be restored. Check repository access and retry.";
const generic = "Failed to rebuild the execution workspace";

describe("workspace reopen failure reporting", () => {
  it("reports the git-restore message only for a failed git-cache step", () => {
    const provisionError = new Error("scripts/provision-worktree.sh: line 826: pnpm: command not found");
    // APP-3308: a provision failure on a workspace with a restoration recipe was
    // reported as a repository access problem.
    expect(workspaceReopenFailureMessage(workspaceReopenDiagnostic("workspace_rebuild", provisionError), provisionError, true))
      .toBe(generic);
    expect(workspaceReopenFailureMessage(workspaceReopenDiagnostic("expiration_locks", new Error("lock")), new Error("lock"), true))
      .toBe(generic);
    const savedCommit = new GitCacheRestorationFailure({ step: "saved_commit", kind: "commit_unavailable" });
    expect(workspaceReopenFailureMessage(workspaceReopenDiagnostic("workspace_rebuild", savedCommit), savedCommit, true))
      .toBe(gitRestore);
    const stepless = new GitCacheRestorationFailure();
    expect(workspaceReopenFailureMessage(workspaceReopenDiagnostic("workspace_rebuild", stepless), stepless, true))
      .toBe(gitRestore);
    expect(workspaceReopenFailureMessage({ step: "source_verify", kind: "remote_unavailable" }, new Error("x"), true))
      .toBe(gitRestore);
    // Without a restoration recipe there is no saved commit to blame.
    expect(workspaceReopenFailureMessage({ step: "source_verify", kind: "remote_unavailable" }, new Error("x"), false))
      .toBe(generic);
  });

  it("recognises only git-cache restoration steps", () => {
    for (const step of ["recipe", "trash_recovery", "source_check", "source_materialize", "source_verify",
      "restore_point", "saved_commit", "workspace_contents"]) expect(isGitCacheRestorationStep(step)).toBe(true);
    for (const step of ["workspace_rebuild", "managed_base", "copy_identity", "expiration_locks", "publish", "transaction", "toString"])
      expect(isGitCacheRestorationStep(step)).toBe(false);
  });

  it("names the failed step and kind in the error message and keeps the diagnostic", () => {
    const error = new ExecutionWorkspaceReopenFailure(generic, { step: "workspace_rebuild", kind: "unknown" });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("ExecutionWorkspaceReopenFailure");
    expect(error.message).toBe(`${generic} (step: workspace_rebuild, kind: unknown)`);
    expect(error.diagnostic).toEqual({ step: "workspace_rebuild", kind: "unknown" });
    expect(new ExecutionWorkspaceReopenFailure(generic, null).message).toBe(generic);
  });
});

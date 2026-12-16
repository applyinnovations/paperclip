import { execFile as execFileCallback } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { and, eq, gte, ne, sql } from "drizzle-orm";
import { activityLog, executionWorkspaces, heartbeatRuns, issues, workspaceRuntimeServices, type Db } from "@paperclipai/db";
import { parseObject } from "../adapters/utils.js";
import { isResolvedInteractionContinuationWakeContext } from "../modules/run-dispatch/index.js";
import { withExecutionWorkspaceLifecycleLock } from "./execution-workspace-lifecycle-lock.js";
import { staleWorktreeQuarantineDir } from "./git-worktree-self-heal.js";
import { IsolatedRepositorySourceBusy, WorkspaceSourceQuarantined, WorkspaceSourceReentrant } from "./workspace-source-lock.js";

/**
 * Self-heal for pre-dispatch workspace failures (APP-7450).
 *
 * A run that failed before the agent started, because its execution workspace
 * was in a broken state or its source lock was briefly contended, used to
 * strand the issue in a Board recovery hold. This module decides, per failed
 * run, whether Paperclip can repair it itself:
 *
 * - `workspace_source_busy` lock contention is retried with the bounded
 *   transient schedule (jittered backoff) before anything escalates.
 * - A broken git worktree (`git_worktree_branch_incoherence`,
 *   `existing_branch_worktree_not_reusable`) is moved out of the active path
 *   and its binding archived, so the retry re-materializes a clean workspace
 *   from the project's source, but only when a deterministic data-loss check
 *   proves nothing local is at risk: the directory is gone or holds no git
 *   worktree, or its tree is clean and its HEAD is already on a remote ref.
 *   Anything else (dirty files, unpushed commits, a git operation in progress,
 *   running services, or a check that cannot complete) fails closed into the
 *   existing operator recovery hold with the verdict recorded as evidence.
 * - A failed project checkout (`git_worktree_base_materialization_failed`) is
 *   not handled here: the execution workspace is not the problem, so
 *   quarantining it repairs nothing, and the existing recovery already routes
 *   repository access to its owner.
 *
 * Quarantine never deletes: the worktree is moved with `git worktree move`
 * under `<repo>/.paperclip/stale-worktrees/` and its HEAD detached so the
 * issue branch can be attached again. Each issue gets at most
 * {@link WORKSPACE_SELF_HEAL_MAX_QUARANTINES} quarantines per failure reason
 * in {@link WORKSPACE_SELF_HEAL_CAP_WINDOW_MS}, so a persistent repository or
 * disk fault escalates instead of looping.
 */

const execFile = promisify(execFileCallback);

export const WORKSPACE_SELF_HEAL_RETRY_REASON = "workspace_self_heal";
export const WORKSPACE_SELF_HEAL_WAKE_REASON = "workspace_self_heal_retry";
export const WORKSPACE_SELF_HEAL_QUARANTINE_ACTION = "execution_workspace.workspace_self_heal_quarantined";
export const WORKSPACE_SELF_HEAL_REFUSED_ACTION = "execution_workspace.workspace_self_heal_refused";
export const WORKSPACE_SELF_HEAL_MAX_QUARANTINES = 2;
export const WORKSPACE_SELF_HEAL_CAP_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Same budget as the bounded transient lane: the retry spends one failure retry. */
const WORKSPACE_SELF_HEAL_FAILURE_RETRY_BUDGET = 2;
const GIT_TIMEOUT_MS = 30_000;
const GIT_REMOTE_TIMEOUT_MS = 15_000;

export const WORKSPACE_SOURCE_BUSY_REASON = "workspace_source_busy";
/** Validation reasons that name a broken execution worktree a clean re-materialization repairs. */
export const WORKSPACE_SELF_HEAL_QUARANTINE_REASONS: ReadonlySet<string> = new Set([
  "git_worktree_branch_incoherence",
  "existing_branch_worktree_not_reusable",
]);

export type WorkspaceSelfHealSafetyVerdict =
  | "workspace_absent"
  | "no_git_worktree"
  | "clean_and_pushed"
  | "dirty"
  | "unpushed_commits"
  | "operation_in_progress"
  | "not_linked_worktree"
  | "unverifiable";

export type WorkspaceSelfHealSafety = {
  safe: boolean;
  verdict: WorkspaceSelfHealSafetyVerdict;
  worktreePath: string;
  headSha: string | null;
  statusEntryCount: number | null;
  /** The remote-tracking ref or remote tip that contains HEAD, when one was found. */
  remoteRef: string | null;
  detail: string | null;
};

export type WorkspaceSelfHealQuarantine = {
  failedExecutionWorkspaceId: string;
  worktreePath: string;
  quarantinedPath: string | null;
  safetyVerdict: WorkspaceSelfHealSafetyVerdict;
  headSha: string | null;
  remoteRef: string | null;
  attempt: number;
  maxAttempts: number;
};

export type WorkspaceSelfHealPlan =
  | { kind: "retry"; reason: string; quarantine: WorkspaceSelfHealQuarantine | null; safety: WorkspaceSelfHealSafety | null }
  | { kind: "refused"; reason: string; refusal: string; executionWorkspaceId: string | null;
      safety: WorkspaceSelfHealSafety | null; attempts: number | null };

type Run = typeof heartbeatRuns.$inferSelect;

type GitResult = { ok: true; stdout: string } | { ok: false; error: string };

async function git(args: string[], cwd: string, timeout = GIT_TIMEOUT_MS): Promise<GitResult> {
  try {
    const { stdout } = await execFile("git", ["-C", cwd, ...args], {
      cwd,
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    });
    return { ok: true, stdout };
  } catch (error) {
    const failure = error as { stderr?: unknown; message?: unknown };
    const text = typeof failure.stderr === "string" && failure.stderr.trim()
      ? failure.stderr : String(failure.message ?? error);
    return { ok: false, error: text.trim().slice(0, 500) };
  }
}

const IN_PROGRESS_MARKERS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"];

function verdict(
  worktreePath: string,
  value: WorkspaceSelfHealSafetyVerdict,
  extra: Partial<Omit<WorkspaceSelfHealSafety, "safe" | "verdict" | "worktreePath">> = {},
): WorkspaceSelfHealSafety {
  return {
    safe: value === "workspace_absent" || value === "no_git_worktree" || value === "clean_and_pushed",
    verdict: value,
    worktreePath,
    headSha: extra.headSha ?? null,
    statusEntryCount: extra.statusEntryCount ?? null,
    remoteRef: extra.remoteRef ?? null,
    detail: extra.detail ?? null,
  };
}

async function remoteRefContaining(worktreePath: string, headSha: string): Promise<string | null> {
  // Remote-tracking refs record what a remote held at the last fetch or push.
  const tracking = await git(["for-each-ref", "--contains", headSha, "--format=%(refname)", "refs/remotes"], worktreePath);
  if (tracking.ok) {
    const ref = tracking.stdout.split("\n").map((line) => line.trim()).find(Boolean);
    if (ref) return ref;
  }
  // A push by URL (for example a WIP push) updates no tracking ref, so ask the
  // remotes directly. A remote tip that is HEAD, or descends from it, proves it.
  const remotes = await git(["remote"], worktreePath);
  if (!remotes.ok) return null;
  for (const remote of remotes.stdout.split("\n").map((line) => line.trim()).filter(Boolean)) {
    const listed = await git(["ls-remote", "--heads", remote], worktreePath, GIT_REMOTE_TIMEOUT_MS);
    if (!listed.ok) continue;
    for (const line of listed.stdout.split("\n")) {
      const [tip, ref] = line.trim().split(/\s+/);
      if (!tip || !ref) continue;
      if (tip === headSha) return `${remote}:${ref}`;
      const present = await git(["cat-file", "-e", `${tip}^{commit}`], worktreePath);
      if (!present.ok) continue;
      const ancestor = await git(["merge-base", "--is-ancestor", headSha, tip], worktreePath);
      if (ancestor.ok) return `${remote}:${ref}`;
    }
  }
  return null;
}

/**
 * Decides whether a damaged worktree can be replaced without losing work.
 * Every path that cannot prove safety returns an unsafe verdict.
 */
export async function inspectWorkspaceSelfHealSafety(worktreePathInput: string): Promise<WorkspaceSelfHealSafety> {
  const worktreePath = path.resolve(worktreePathInput);
  let stats;
  try {
    stats = await fs.lstat(worktreePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return verdict(worktreePath, "workspace_absent");
    return verdict(worktreePath, "unverifiable", { detail: `Could not read the workspace path: ${(error as Error).message}` });
  }
  if (!stats.isDirectory()) {
    return verdict(worktreePath, "unverifiable", { detail: "The workspace path is not a directory." });
  }
  try {
    await fs.lstat(path.join(worktreePath, ".git"));
  } catch (error) {
    // No `.git` in the directory itself: no git state lives here, and the
    // move below keeps any files intact.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return verdict(worktreePath, "no_git_worktree");
    return verdict(worktreePath, "unverifiable", { detail: `Could not read the workspace .git entry: ${(error as Error).message}` });
  }

  const dirs = await git(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], worktreePath);
  if (!dirs.ok) return verdict(worktreePath, "unverifiable", { detail: dirs.error });
  const [gitDir, commonDir] = dirs.stdout.split("\n").map((line) => line.trim());
  if (!gitDir || !commonDir || path.resolve(gitDir) === path.resolve(commonDir)) {
    // The main checkout or a standalone clone is never moved.
    return verdict(worktreePath, "not_linked_worktree", { detail: "The workspace is not a linked git worktree." });
  }
  for (const marker of IN_PROGRESS_MARKERS) {
    if (await fs.lstat(path.join(gitDir, marker)).then(() => true, () => false)) {
      return verdict(worktreePath, "operation_in_progress", { detail: `A git operation is in progress (${marker}).` });
    }
  }

  const status = await git(["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"], worktreePath);
  if (!status.ok) return verdict(worktreePath, "unverifiable", { detail: status.error });
  const statusEntryCount = status.stdout.split("\n").filter((line) => line.trim().length > 0).length;
  const head = await git(["rev-parse", "--verify", "HEAD^{commit}"], worktreePath);
  if (!head.ok) return verdict(worktreePath, "unverifiable", { statusEntryCount, detail: head.error });
  const headSha = head.stdout.trim();
  if (statusEntryCount > 0) return verdict(worktreePath, "dirty", { headSha, statusEntryCount });

  const remoteRef = await remoteRefContaining(worktreePath, headSha);
  if (!remoteRef) {
    return verdict(worktreePath, "unpushed_commits", { headSha, statusEntryCount,
      detail: "HEAD is not on any remote ref Paperclip could verify." });
  }
  return verdict(worktreePath, "clean_and_pushed", { headSha, statusEntryCount, remoteRef });
}

/**
 * Moves a workspace proven safe out of the active path. A linked worktree is
 * moved with git (so its registration follows) and detached, which frees the
 * issue branch for the fresh worktree. Returns the new path, or null when
 * nothing was on disk.
 */
export async function quarantineWorkspaceDirectory(input: {
  safety: WorkspaceSelfHealSafety;
  runId: string;
  now?: Date;
}): Promise<string | null> {
  const { safety } = input;
  if (!safety.safe) throw new Error(`Refusing to quarantine an unsafe workspace (${safety.verdict}).`);
  if (safety.verdict === "workspace_absent") return null;
  const now = input.now ?? new Date();
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const name = `${path.basename(safety.worktreePath)}-${stamp}-${input.runId.slice(0, 8)}`;

  if (safety.verdict === "no_git_worktree") {
    const target = path.join(path.dirname(safety.worktreePath), ".paperclip-quarantined", name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.rename(safety.worktreePath, target);
    return target;
  }

  const common = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], safety.worktreePath);
  if (!common.ok) throw new Error(`Could not resolve the worktree repository: ${common.error}`);
  const commonDir = common.stdout.trim();
  if (path.basename(commonDir) !== ".git") throw new Error(`Unsupported repository layout at ${commonDir}.`);
  const repoRoot = path.dirname(commonDir);
  const target = path.join(staleWorktreeQuarantineDir(repoRoot), name);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const moved = await git(["worktree", "move", safety.worktreePath, target], repoRoot);
  if (!moved.ok) throw new Error(`git worktree move failed: ${moved.error}`);
  const detached = await git(["checkout", "--detach"], target);
  if (!detached.ok) throw new Error(`Could not detach the quarantined worktree: ${detached.error}`);
  return target;
}

/** A transient source-lock wait that ran out, not a quarantined or re-entrant source. */
export function isWorkspaceSourceBusyFailure(error: unknown): boolean {
  for (let cause = error, depth = 0; cause && depth < 5; cause = (cause as { cause?: unknown }).cause, depth++) {
    if (cause instanceof WorkspaceSourceQuarantined || cause instanceof WorkspaceSourceReentrant) return false;
    if (cause instanceof IsolatedRepositorySourceBusy && cause.message === WORKSPACE_SOURCE_BUSY_REASON) return true;
  }
  return false;
}

export async function countRecentWorkspaceSelfHealQuarantines(db: Db, input: {
  companyId: string; issueId: string; reason: string; now: Date;
}) {
  const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(activityLog).where(and(
    eq(activityLog.companyId, input.companyId),
    eq(activityLog.action, WORKSPACE_SELF_HEAL_QUARANTINE_ACTION),
    gte(activityLog.createdAt, new Date(input.now.getTime() - WORKSPACE_SELF_HEAL_CAP_WINDOW_MS)),
    sql`${activityLog.details} ->> 'issueId' = ${input.issueId}`,
    sql`${activityLog.details} ->> 'selfHealReason' = ${input.reason}`,
  ));
  return Number(row?.count ?? 0);
}

function readString(value: unknown) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function refused(reason: string, refusal: string, extra: {
  executionWorkspaceId?: string | null; safety?: WorkspaceSelfHealSafety | null; attempts?: number | null;
} = {}): WorkspaceSelfHealPlan {
  return { kind: "refused", reason, refusal, executionWorkspaceId: extra.executionWorkspaceId ?? null,
    safety: extra.safety ?? null, attempts: extra.attempts ?? null };
}

/**
 * Plans the self-heal for one failed run, moving a proven-safe worktree aside.
 * Returns null when the failure is not one this module owns, so the caller
 * keeps its existing escalation unchanged.
 */
export async function planWorkspaceSelfHeal(db: Db, run: Run, input: {
  sourceBusy: boolean;
  now?: Date;
  failureRetriesUsed: number;
}): Promise<WorkspaceSelfHealPlan | null> {
  const now = input.now ?? new Date();
  const issueId = run.scopeKind === "issue" ? run.issueId : null;
  if (!issueId || run.status !== "failed" || run.runtimeMode !== "legacy") return null;
  if (isResolvedInteractionContinuationWakeContext(run.contextSnapshot)) return null;
  const resultJson = parseObject(run.resultJson);
  const recovery = parseObject(resultJson.executionRecovery);
  // Only failures before the agent started: nothing it did can be lost or repeated.
  if (recovery.kind !== "bootstrap" || recovery.providerWorkStarted !== false) return null;
  if (input.failureRetriesUsed >= WORKSPACE_SELF_HEAL_FAILURE_RETRY_BUDGET) return null;

  if (input.sourceBusy && run.errorCode === "setup_failed") {
    return { kind: "retry", reason: WORKSPACE_SOURCE_BUSY_REASON, quarantine: null, safety: null };
  }
  if (run.errorCode !== "workspace_validation_failed") return null;
  const validation = parseObject(resultJson.workspaceValidation);
  const reason = readString(validation.reason);
  if (!reason) return null;
  if (!WORKSPACE_SELF_HEAL_QUARANTINE_REASONS.has(reason)) return null;

  const [issue] = await db.select({ executionWorkspaceId: issues.executionWorkspaceId }).from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)));
  const workspaceId = readString(validation.executionWorkspaceId) ?? readString(validation.persistedExecutionWorkspaceId)
    ?? readString(validation.issueExecutionWorkspaceId) ?? issue?.executionWorkspaceId ?? null;
  if (!issue || !workspaceId) return refused(reason, "no_bound_workspace");
  const [workspace] = await db.select().from(executionWorkspaces).where(and(
    eq(executionWorkspaces.id, workspaceId), eq(executionWorkspaces.companyId, run.companyId)));
  if (!workspace || workspace.sourceIssueId !== issueId || issue.executionWorkspaceId !== workspace.id) {
    return refused(reason, "workspace_not_owned_by_issue", { executionWorkspaceId: workspaceId });
  }
  if (workspace.providerType !== "git_worktree" || !["active", "idle"].includes(workspace.status)) {
    return refused(reason, "workspace_not_local_git_worktree", { executionWorkspaceId: workspace.id });
  }
  const worktreePath = readString(workspace.providerRef) ?? readString(workspace.cwd);
  const reportedPath = readString(validation.worktreePath) ?? readString(validation.executionWorkspaceCwd);
  if (!worktreePath || (reportedPath && path.resolve(reportedPath) !== path.resolve(worktreePath))) {
    return refused(reason, "workspace_path_mismatch", { executionWorkspaceId: workspace.id });
  }

  const attempts = await countRecentWorkspaceSelfHealQuarantines(db, { companyId: run.companyId, issueId, reason, now });
  if (attempts >= WORKSPACE_SELF_HEAL_MAX_QUARANTINES) {
    return refused(reason, "attempt_cap_reached", { executionWorkspaceId: workspace.id, attempts });
  }

  const runningServices = await db.select({ id: workspaceRuntimeServices.id }).from(workspaceRuntimeServices).where(and(
    eq(workspaceRuntimeServices.companyId, run.companyId),
    eq(workspaceRuntimeServices.executionWorkspaceId, workspace.id),
    ne(workspaceRuntimeServices.status, "stopped"))).limit(1);
  if (runningServices.length > 0) {
    return refused(reason, "runtime_services_running", { executionWorkspaceId: workspace.id, attempts });
  }

  const precheck = await inspectWorkspaceSelfHealSafety(worktreePath);
  if (!precheck.safe) {
    return refused(reason, "data_loss_risk", { executionWorkspaceId: workspace.id, safety: precheck, attempts });
  }

  let outcome: { safety: WorkspaceSelfHealSafety; quarantinedPath: string | null } | { refusal: string; safety: WorkspaceSelfHealSafety };
  try {
    outcome = await withExecutionWorkspaceLifecycleLock(db, workspace.id, async (tx) => {
      const [fresh] = await tx.select({ status: executionWorkspaces.status, providerRef: executionWorkspaces.providerRef,
        cwd: executionWorkspaces.cwd }).from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
      if (!fresh || !["active", "idle"].includes(fresh.status)
        || (readString(fresh.providerRef) ?? readString(fresh.cwd)) !== worktreePath) {
        return { refusal: "workspace_changed", safety: precheck };
      }
      // Re-check under the lock: nothing may have been written since.
      const safety = await inspectWorkspaceSelfHealSafety(worktreePath);
      if (!safety.safe) return { refusal: "data_loss_risk", safety };
      return { safety, quarantinedPath: await quarantineWorkspaceDirectory({ safety, runId: run.id, now }) };
    });
  } catch (error) {
    // The workspace is busy or the move failed: leave it as it was and let
    // the bounded retry try again with the workspace untouched.
    if (error instanceof IsolatedRepositorySourceBusy || (error instanceof Error && error.message === "lifecycle_busy")) {
      return { kind: "retry", reason, quarantine: null, safety: precheck };
    }
    return refused(reason, "quarantine_failed", { executionWorkspaceId: workspace.id, attempts,
      safety: { ...precheck, detail: error instanceof Error ? error.message.slice(0, 500) : String(error) } });
  }
  if ("refusal" in outcome) {
    return refused(reason, outcome.refusal, { executionWorkspaceId: workspace.id, safety: outcome.safety, attempts });
  }
  return {
    kind: "retry",
    reason,
    safety: outcome.safety,
    quarantine: {
      failedExecutionWorkspaceId: workspace.id,
      worktreePath,
      quarantinedPath: outcome.quarantinedPath,
      safetyVerdict: outcome.safety.verdict,
      headSha: outcome.safety.headSha,
      remoteRef: outcome.safety.remoteRef,
      attempt: attempts + 1,
      maxAttempts: WORKSPACE_SELF_HEAL_MAX_QUARANTINES,
    },
  };
}

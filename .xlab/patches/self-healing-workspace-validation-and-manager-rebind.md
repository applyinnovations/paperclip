# Self-heal a busy workspace source or a broken worktree proven safe, and let managers reconcile a workspace branch

- Branch: `APP-7450-build-self-healing-workspace_validation_failed-source_unavailable-auto-quarantine-clean-re-materialize-plus-cto`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal
- Review-by: 2027-03-16
- Why-not-Layer-0: The decision happens in the heartbeat setup-failure path (`failRunSetup`) and in the bounded retry scheduler's quarantine transaction, and the authorization is a server route guard. No plugin hook, deployment setting or runtime image can retry a failed run, archive its workspace binding or change who may call `reconcile-branch`.

A run that failed before the agent started because its git worktree was on the wrong branch (`git_worktree_branch_incoherence`) or could not be reused (`existing_branch_worktree_not_reusable`), or because its workspace source lock wait ran out (`workspace_source_busy`), put the issue in a Board recovery hold (for example APP-6399). Only the Board could reconcile the workspace branch, so a CTO or manager had to wait for a person.

- **Busy source.** A `setup_failed` run whose cause is a transient `IsolatedRepositorySourceBusy("workspace_source_busy")` (not a quarantined or re-entrant source) gets the bounded transient retry (30 s, then 60 s, with jitter) in the new `workspace_self_heal` lane before anything escalates.
- **Broken worktree.** Before any repair, `inspectWorkspaceSelfHealSafety` decides if work could be lost. It is safe only when the directory is gone, has no `.git`, or is a linked worktree with a clean tree (tracked, untracked and submodule changes count) and a HEAD on a remote ref (a remote-tracking ref, or a remote tip from `git ls-remote` that is HEAD or contains it). Dirty files, unpushed commits, a git operation in progress, the main checkout, running runtime services, a binding the issue does not own, or a check that cannot finish all refuse. A refusal keeps the existing operator hold and records the verdict in the run's `resultJson.workspaceSelfHeal`, a run event and an `execution_workspace.workspace_self_heal_refused` activity.
- When safe, under the workspace lifecycle lock (with the check repeated), the worktree is moved with `git worktree move` to `<repo>/.paperclip/stale-worktrees/` and detached so its branch can be attached again. Nothing is deleted. The existing `quarantine_failed_workspace_and_retry_clean` step in `scheduleBoundedRetryForRun` then archives the binding, detaches it from the issue and schedules the retry. The retry realizes a fresh workspace from the project source and binds it to the issue. The `execution_workspace.workspace_self_heal_quarantined` activity records the actor, agent, run, old workspace, safety verdict and attempt.
- At most two quarantines per issue and failure reason in 24 hours; the third failure keeps the hold (`attempt_cap_reached`). The retry also spends the run chain's shared failure budget.
- `git_worktree_base_materialization_failed` and `remote_workspace_source_unavailable` are out of scope: they are project-source or configuration faults that a new execution workspace cannot repair, and their recovery already routes them to the owner.
- **Manager reconcile.** `POST /execution-workspaces/:id/reconcile-branch` accepts the Board as before, or an agent that passes `assertCanReconcileExecutionWorkspaceAsManager`: the runtime-service checks (company, trust boundary, run scope) plus a standard-trust CEO, or an agent strictly above the assignee of an open issue that uses the workspace in the reporting line (the assignee itself is refused). Agents may use `forward` and `quarantine_restore` (no local delta discarded, or a rescue ref kept); `override` stays Board-only. The activity records `agentId`, `runId`, the old and new workspace and a safety verdict. `login-handoff` and every `runtime:confirm_owner_stop` route stay Board-only.

No schema change.

## Where it lives

- `server/src/services/workspace-self-heal.ts` (new): safety inspection, quarantine move, busy-source detection, attempt cap and the per-run plan.
- `server/src/services/heartbeat/workspace-self-heal-retry.ts` (new): the setup-failure lane that schedules the retry or records a refusal.
- `server/src/services/heartbeat/retries.ts`, inline: `scheduleBoundedRetryForRun` takes `workspaceSelfHealQuarantine` and reuses its quarantine transaction for the `workspace_self_heal` lane.
- `server/src/services/heartbeat/run-completion.ts`, inline: one optional dependency and one `.then` in `failRunSetup`. `server/src/services/heartbeat.ts`: one import and one dependency line.
- `server/src/routes/workspace-runtime-service-authz.ts`: `assertCanReconcileExecutionWorkspaceAsManager`. `server/src/routes/execution-workspaces.ts`, inline: the `reconcile-branch` guard and audit fields.
- Tests: `server/src/services/workspace-self-heal.test.ts`, `server/src/__tests__/heartbeat-retry-scheduling.test.ts`, `server/src/__tests__/workspace-runtime-service-authz.test.ts`, `server/src/__tests__/execution-workspaces-routes.test.ts`.

## Why `keep-minimal`

The new behavior sits in two new files. Upstream files get a few lines at the existing decision points: the setup-failure retry chain, the quarantine record in the retry scheduler and the route guard. Neither point has a hook a plugin could use. Both changes are generic. Offer them upstream after they have run in production, and switch to `upstream-pr` with the PR link.

# Runs fall back to a fresh workspace when the issue's reused workspace was archived, and recovery blocks name the setup cause

- Branch: `APP-3029-run-fails-in-setup-and-issue-strands-in-blocked-when-its-reused-execution-workspace-was-archived` ([#299](https://github.com/applyinnovations/paperclip/pull/299))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

On 2026-12-04 at least 12 issues (APP-574, APP-917, APP-1487, APP-1549, APP-1509 and others) failed every run in setup: "requested inherited execution workspace reuse for …, but the workspace could not be restored". Each issue's `reuse_existing` binding pointed at an execution workspace archived after a failed reopen (`cleanupReason: reopen_failed`). Recovery then moved each issue to `blocked` with a generic "no live execution path" notice that hid the cause. Resuming them failed the same way, until someone cleared the binding by hand.

- When the issue itself owns a `reuse_existing` binding to an archived or missing workspace, environment selection drops the reuse request and the archived row. Preparation then realizes a fresh workspace from the issue's project workspace selection and rebinds the issue through the existing `bindTaskWorkspace` path. The run posts a system comment naming the old workspace. Bindings a run pins itself (an admitted native execution, a retained Retry workspace, a fresh attempt) still fail loudly with `inherited_workspace_reuse_unavailable` (APP-2521).
- When the source run failed before the agent started (`setup_failed` or `workspace_validation_failed`), the stranded-recovery escalation notice appends the run's error to its body. That error already includes the remediation.
- The escalation comment is deduped per recovery action and source run, and is no longer limited to the action's first attempt. So a reused recovery action no longer blocks an issue without a notice.

No schema change.

## Where it lives

- `server/src/services/heartbeat/workspaces.ts`: the new helpers `resolveInheritedExecutionWorkspaceFallback` and `formatInheritedExecutionWorkspaceFallbackComment`, plus an updated comment in `provisionExecutionWorkspaceForFreshnessDecision`.
- `server/src/services/heartbeat/environment-selection.ts` (`selectHeartbeatEnvironment`), inline: it applies the fallback, posts the comment and returns `inheritedWorkspaceFallback`. It takes `issuesSvc` as a new service dependency, which `server/src/services/heartbeat.ts` passes in (one line).
- `server/src/services/recovery/stranded-notice.ts` (`buildStrandedRecoveryEscalationNotice`), inline: the pre-start failure sentence.
- `server/src/services/recovery/service.ts` (`applyStrandedAssignedIssueEscalation`), inline: escalation comment gating and dedupe.
- Tests: `server/src/services/heartbeat/workspace-preparation.test.ts`, `server/src/services/heartbeat/environment-selection.test.ts`, `server/src/__tests__/heartbeat-workspace-session.test.ts` and `server/src/services/recovery/stranded-notice.test.ts` gain cases. `server/src/__tests__/heartbeat-execution-configuration.test.ts` and `server/src/services/workspace-recovery-preparation.test.ts` only pass the new `issuesSvc` dependency.

## Why `keep-minimal`

The fallback changes which workspace upstream's environment selection asks preparation to restore. The notice change sits inside upstream's escalation builder and gating. Neither has a hook or policy parameter a plugin could use. The fallback is a small pure helper plus a few lines at the existing decision point. Both are generic bug fixes: offer them upstream after they have run in production, and switch to `upstream-pr` with the PR link. Drop this record (`drop-on-upstream`) if upstream recovers archived reuse bindings itself.

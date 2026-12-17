# Plugin wake refusals are a typed outcome (`WAKE_REFUSED`) logged below `error`, with the `issueId`

- Branch: `APP-2766-build-log-plugin-wake-refusals-blocked-issue-etc-as-typed-non-error-outcomes-with-issueid` ([#269](https://github.com/applyinnovations/paperclip/pull/269)); APP-7323 ([#489](https://github.com/applyinnovations/paperclip/pull/489))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

On xlab at `e9658e4` (3 Dec 2026), a plugin asking to wake a blocked issue logged `host handler error` at level 50 about 5 times a minute, with no `issueId`: about 80% of all Paperclip errors (APP-2720, APP-2766). The host threw a plain `Error` for each expected wake refusal, and the worker manager logged every handler throw as an error.

- `issues.requestWakeup` and `issues.requestWakeups` throw `PluginWakeRefusedError` for the four refusals: `no_assignee`, `not_wakeable_status`, `blocked_by_unresolved_blockers` (with the blocker ids and identifiers) and `budget_blocked`. The messages are unchanged, because deployed plugins match on them.
- APP-3254 ([#333](https://github.com/applyinnovations/paperclip/pull/333)) adds a fifth refusal, `agent_not_invokable` (with `agentId` and `agentBlockReason`): when `heartbeat.wakeup` refuses because the assignee is paused, terminated, pending approval or has a broken reporting chain. It matches the typed invokability `reason` the heartbeat attaches to its 409, not the message (`Agent is not invokable in its current state`, unchanged). Any other `heartbeat.wakeup` error is rethrown as is. The heartbeat still saves its pause-wake intent before refusing.
- The worker manager logs these at `info` (`host handler refused wake request`) with `method`, `issueId`, `code` and the refusal data. Every other handler throw still logs `host handler error` at `error`.
- The worker gets JSON-RPC code `WAKE_REFUSED` (`-32007`, new in `PLUGIN_RPC_ERROR_CODES`) and the refusal as `error.data` (`PluginWakeRefusalData`). The SDK exports `isPluginWakeRefusal(err)`. Plugins that only read the message see the same text as before.
- The SDK test harness throws the same typed refusal.
- APP-7323 lets a comment-backed wake past `blocked_by_unresolved_blockers` only (part of APP-5717: a GitHub comment mirrored onto a dependency-blocked intake issue did not wake its assignee). `issues.requestWakeup` takes optional `commentId`/`commentIds` (no new capability). The host keeps the ids that are live comments on the same company and issue not written by the assignee (at most 25). If any remain, the wake skips the blocker refusal (every other refusal still applies) and carries `wakeCommentIds`, `commentId` and `pluginCommentWake: true`. If none remain, the refusal is the same as before. At run time `verifyPluginCommentWake` checks the flag again. It needs a `system` request (or a server-created retry) and a comment that still verifies. Only then do `enqueueWakeup`, `claimQueuedRun` and the run-dispatch gates admit the wake as a bounded `dependencyBlockedInteraction`. The blockers stay, the issue stays `blocked`, and pause holds still apply.

No schema change.

## Where it lives

- New file `server/src/services/plugin-wake-refusal.ts` (the error class).
- New file `server/src/services/plugin-comment-wake.ts` (APP-7323: comment id normalizing and verification), called from `requestWakeup` and from one line in `verifyDependencyBlockedExceptionWake` (`server/src/services/recovery/blocker-stall-wakeups.ts`). `server/src/modules/run-dispatch/adapters/postgres.ts` adds `pluginCommentWake` to the two conditions that already call that verifier.
- Inline in `server/src/services/plugin-host-services.ts`: one helper, `assertIssueWakeable`, replaces the duplicated checks in `requestWakeup` and `requestWakeups`; a second, `wakeIssueAssigneeForPlugin`, wraps their `heartbeat.wakeup` call (APP-3254).
- `server/src/services/agent-invokability.ts`: the block-reason union becomes a const list with an `isAgentInvokabilityBlockReason` guard (APP-3254).
- Inline in `server/src/services/plugin-worker-manager.ts` (`dispatchWorkerRequest` catch): one branch on `isPluginWakeRefusedError`.
- `packages/plugins/sdk/src/protocol.ts` (`WAKE_REFUSED`, `PluginWakeRefusalData`, `isPluginWakeRefusal`), `index.ts` exports, `testing.ts` harness.
- Tests: `server/src/__tests__/plugin-worker-manager.test.ts`, `plugin-orchestration-apis.test.ts`, `plugin-sdk-orchestration-contract.test.ts`, `heartbeat-dependency-scheduling.test.ts` (upstream files, with added or tightened cases).

## Why `keep-minimal`

The change is inside upstream's host-service wake checks and the worker manager's handler catch; neither has a hook a plugin could use. It is generic and a fit for upstream: offer it after it has run in production, then switch to `upstream-pr` with the link. Drop this record (`drop-on-upstream`) if upstream ships its own typed refusal.

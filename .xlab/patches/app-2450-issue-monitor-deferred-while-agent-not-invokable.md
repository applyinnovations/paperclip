# A due issue monitor waits while its agent is paused, pending approval or budget-blocked, instead of being cleared (`heartbeat/issue-monitor-agent-hold.ts`)

- Branch: `APP-2450-issue-monitor-is-cleared-for-good-when-the-assignee-is-briefly-not-invokable-dispatch_skipped` ([#252](https://github.com/applyinnovations/paperclip/pull/252))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

The scheduler cleared any issue monitor whose dispatch failed with a 4xx (`clearReason: dispatch_skipped`). That included a 409 "Agent is not invokable in its current state" from a paused agent, which is a temporary state of the agent and says nothing about the monitor. On APP-2263 a monitor that came due during an overnight operator pause was dropped with no retry and no recovery, and the task sat with no wake path for six hours.

Now a 409 whose details say `paused`, `pending_approval` or a budget scope releases the claim with an `issue.monitor_deferred` diagnostic (`reason: agent_not_invokable`, `blockerCause: agent_paused|agent_pending_approval|budget_blocked`). It keeps `monitorNextCheckAt` and the attempt count, so the monitor fires on the first tick after the agent can run. `timeoutAt` and `maxAttempts` still bound it through the existing exhaustion and owner-recovery path. Any other client refusal still clears the monitor, but now posts a comment on the issue in the same transaction, so the dropped wake path is visible. No schema change.

## Where it lives

- Fork-owned: `server/src/services/heartbeat/issue-monitor-agent-hold.ts` (`issueMonitorAgentHoldCause`, which refusals are a temporary hold; `issueMonitorDispatchSkippedComment`, the comment body) and its test file `server/src/__tests__/issue-monitor-agent-hold.test.ts` (helper unit tests; paused agent keeps the monitor and it fires once after resume; terminated agent clears it with one comment).
- Inline in `server/src/services/heartbeat/scheduling.ts` (`dispatchClaimedIssueMonitor`'s `catch`): one import, a five-line branch that calls the helper and the existing `releaseIssueMonitorWithDiagnostic`, and in the existing clear transaction a `returning` plus one `insertIssueComment` call.
- Inline in `server/src/__tests__/issue-monitor-scheduler.test.ts`: the existing test `clears due monitors that cannot be dispatched and records a skip` seeds a `terminated` agent instead of a `paused` one (two lines), because a paused agent no longer clears the monitor.

## Why `keep-minimal`

The change is a decision inside upstream's monitor dispatch `catch`: whether a client error clears the monitor or releases it, and what the clear transaction writes. `createHeartbeatScheduling` exposes no hook or policy parameter for that, and the clear must happen in the same transaction as the comment, so a wrapper or plugin cannot change it from outside. Everything that can move out has: the classification and the comment live in the fork-owned module, and the new tests in a fork-owned test file. The upstream test edit is the minimum needed because it asserted the old behaviour for a paused agent. The fix is generic; offer it upstream after it has run in production and switch to `upstream-pr` with the PR link. Drop this record (`drop-on-upstream`) if upstream stops clearing monitors for a temporary agent hold.

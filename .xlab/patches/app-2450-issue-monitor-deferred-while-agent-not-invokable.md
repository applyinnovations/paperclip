# A due issue monitor waits while its agent is paused, pending approval or budget-blocked, instead of being cleared

- Branch: `APP-2450-issue-monitor-is-cleared-for-good-when-the-assignee-is-briefly-not-invokable-dispatch_skipped` ([#252](https://github.com/applyinnovations/paperclip/pull/252))
- Upstream status: Not yet offered; generic, to be offered upstream after merge
- Disposition: upstream-pr

The scheduler cleared any issue monitor whose dispatch failed with a 4xx (`clearReason: dispatch_skipped`). That included a 409 "Agent is not invokable in its current state" from a paused agent, which is a temporary state of the agent and says nothing about the monitor. On APP-2263 a monitor that came due during an overnight operator pause was dropped with no retry and no recovery, and the task sat with no wake path for six hours.

Now a 409 whose details say `paused`, `pending_approval` or a budget scope releases the claim with an `issue.monitor_deferred` diagnostic (`reason: agent_not_invokable`, `blockerCause: agent_paused|agent_pending_approval|budget_blocked`). It keeps `monitorNextCheckAt` and the attempt count, so the monitor fires on the first tick after the agent can run. `timeoutAt` and `maxAttempts` still bound it through the existing exhaustion and owner-recovery path. Any other client refusal still clears the monitor, but now posts a comment on the issue in the same transaction, so the dropped wake path is visible. No schema change.

Lifecycle: nothing in it is fork-specific, so it is offered upstream as one PR after merge and the upstream PR is linked here. When upstream ships an equivalent, this record and the change are dropped.

## Footprint

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/heartbeat/scheduling.ts` | upstream | One early branch in the monitor dispatch `catch`, a `returning` and comment insert in the existing clear transaction, and two small helpers (`temporaryAgentHoldCause`, `monitorDispatchSkippedComment`) |
| `server/src/__tests__/issue-monitor-scheduler.test.ts` | upstream test file | The paused-agent test now expects the monitor to be kept and to fire after resume; a terminated-agent test expects clear plus one comment |

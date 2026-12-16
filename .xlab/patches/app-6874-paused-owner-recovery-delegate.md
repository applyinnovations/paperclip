# Surface manager delegate and omit dead Board Retry on paused-owner recovery actions

- Branch: `APP-6874-build-surface-manager-delegate-and-stop-offering-dead-board-retry-on-paused-owner-recovery-actions-paperclip`, `fix/qualification-f415a7f` ([#431](https://github.com/applyinnovations/paperclip/pull/431))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: `keep-minimal` — small seam helper with minimal inline calls in stranded recovery and `/attention`; offer upstream once proven in production

When a paused or otherwise non-invokable agent owns a stranded task or pending `in_review` stage (for example, a budget-paused owner without a saved wait path, a paused reviewer on an `in_review` stage, or a previously-escalated recovery action), stranded-work recovery fell through to `RETRY_FROM_SAVED_WORK_NEXT_ACTION` (`"This attempt could not be finished. Press Retry to start it again from the saved work."`) and never surfaced the owner's reachable manager (`agents.reportsTo`). Pressing Retry cannot start work while the agent remains paused.

## What this patch changes

- **`server/src/services/recovery/paused-owner-delegate.ts`** (new helper module):
  - `resolveUnavailableOwnerDelegate`: reuses `reachableManager` from `attention-source-eligibility.ts` to resolve the paused/non-invokable owner's invokable manager (`agents.reportsTo`).
  - `buildUnavailableOwnerNextAction` / `buildUnavailableOwnerNoticeSeed`: produces honest recovery `nextAction` and notice text that never offers `"Press Retry"` while the owner cannot run, naming the reachable manager as delegate (and lifting the budget hold when `pauseReason === "budget"`) or advising resume/reassignment when no reachable manager exists.
  - `wakePausedOwnerRecoveryDelegate`: sends one idempotent wake (`issue_paused_owner_recovery_delegate`) keyed on `recoveryActionId + fingerprint` (mirroring `terminal-blocker-auto-wake.ts`) after checking `issue:read` authorization for the delegate manager.
- **`server/src/services/recovery/service.ts`** & **`server/src/services/recovery/stranded-notice.ts`**:
  - Adds `pauseReason` to `strandedAgentFields`.
  - Resolves the delegate on `!agentInvokable` escalations (non-review, `in_review`, and budget-block paths), persists `delegateAgentId`, `delegateAgentName`, `ownerAgentStatus`, and `ownerPauseReason` in `issue_recovery_actions.evidence`, passes the honest `nextActionOverride`, includes a `Delegate` `agent_link` row in `buildStrandedRecoveryEscalationNotice`, and dispatches the idempotent manager wake post-commit.
  - Preserves all paused-owner skip predicates (`app-6592-paused-owner-keeps-waiting-issues-and-monitors.md`) and leaves unpaused failed-run recovery unchanged.
- **`server/src/services/attention-source-lanes.ts`** & **`server/src/services/attention.ts`**:
  - Surfaces `delegateAgentId` and `delegateAgentName` (from `recovery.evidence` or live lookup via `reachableManager` for previously-escalated tasks) in `subject.metadata`, `subject.title`, `whyNow`, and `detail` on `recovery_action` cards, replacing stale `"Press Retry"` display when the owner is paused.
- **`server/src/__tests__/paused-owner-recovery-delegate.test.ts`**:
  - DB-backed regression tests covering paused owner with reachable manager, root/paused/wake-disabled manager fallbacks, paused reviewer on `in_review`, legacy pre-escalated `/attention` live lookup, and unpaused failed-run negative control.

The issue recovery actions test now requires exactly one authorized wake
for the reachable manager and checks the original owner and idempotency
key. The CI test map runs it alongside the delegate tests when the
recovery service, notice or delegate changes.

# Auto-wake stranded agent-owned terminal blockers before the board card (`issue_terminal_blocker_stranded`)

- Branch: `APP-769-build-app-761-auto-wake-stranded-agent-owned-terminal-blockers-before-surfacing-blocker_attention` ([#141](https://github.com/applyinnovations/paperclip/pull/141)); `APP-2066-attention-suppress-agent-owned-and-zero-impact-terminal-blocker_attention-cards`; `APP-5695-build-collapse-attention-blocker_attention-chains-by-terminalblockerissueid-and-add-manager-escalation-sla`; `APP-2322-attention-wake-the-manager-when-auto-wake-of-an-agent-owned-terminal-blocker-is-exhausted`; [APP-8369 replacement PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-8369-re-push-app-2322-pr-528-to-clean-branch-pr-for-approval-attribution-supersedes-app-8366)
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic stranded terminal-blocker handling (auto-wake, then route to the owner's manager or no card); offer as one upstream PR
- Review-by: 2027-03-14

On the night of 2026-11-27/28 the board got 17 `blocker_attention` cards. Each terminal blocker was `in_review`/`todo` on an idle, unpaused agent with no run, and none needed a human (APP-761). The per-blocked-issue dependency sweep now wakes the blocker's agent at most twice per stall fingerprint (5 min quiet, then 15 min backoff), once per blocker. The blocker card and the stalled-review card wait while a wake is due or in flight, and show at once when a human is needed or with "Auto-woke <agent> 2×, no progress." after the attempts. The gate is in `attention-source-eligibility.ts`, and decision retention uses the same gate. Admission is atomic inside the heartbeat queue: a new `issueStateGuard.oncePerIdempotencyKey` re-checks the wake key under the blocker's issue row lock, so concurrent sweeps admit one wake per attempt without holding a connection of their own (safe on `DATABASE_POOL_MAX=1`), and blocked issues the woken agent cannot read are redacted from its context. No schema change

## Folded follow-up records

These records extended this change's own carried code and could not ship or drop without it, so they are one logical carried change (APP-6890). Their text is kept as it was; their branches and PRs are on the `Branch:` line above.

### Stalled agent-owned terminal blockers go to the owner's manager; blockers that block nothing get no board card

Folded from `app-2066-route-agent-owned-terminal-blockers-to-the-manager.md` (APP-6890). Former upstream status: Not offered; depends on `app-769-build-app-761-auto-wake-stranded-agent-owned-terminal-blockers-before-surfacing-blocker-attention.md`, which is not upstream Former disposition: `keep-minimal`.

Extends `app-769-…-before-surfacing-blocker-attention.md`. An audit (APP-2031) found 115 of 119 terminal-blocker `blocker_attention` cards were for agent-owned blockers, and 38 said "Blocks 0 tasks and needs human attention."

One rule, `terminalBlockerRoutesToBoard` in `attention-source-eligibility.ts`, now decides who hears about a stranded terminal blocker. The Inbox feed, its `summaryOnly` badge count and decision retention all apply it through `terminalBlockerRequiresAttention`, using routing facts from `loadTerminalBlockerRouting`:

- user-assigned: board card, as before (even when it blocks nothing);
- blocks no open, visible task: no card;
- agent-owned, and the owner's manager (`agents.reportsTo`) can take a wake: no card. The APP-761 sweep wakes the manager once per stall fingerprint, after the owner's two auto-wakes are used up or straight away when the owner cannot take a wake (paused, errored, wake-on-demand off, or a status an owner wake does not move). Key: `issue_terminal_blocker_stranded:manager:<issueId>:<fingerprint>`. It is not an owner-attempt key, and it uses the same `oncePerIdempotencyKey` admission and owner state guard;
- agent-owned with no reachable manager (a root agent, or a paused or terminated manager): board card, as before. The board is that agent's manager;
- unassigned: board card, as before.

The human `unblockDescriptor` card (`blocked-owner:`) and the cancelled-blocker cards are unchanged. The manager's wake prompt says which report owns the blocker and why the manager is being asked. If the manager cannot read the blocker, the wake is withheld and logged (`terminal_blocker_manager_escalation_unreadable`). No schema change.

#### Footprint (`keep-minimal`)

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/attention-source-eligibility.ts` | APP-769 fork section | Routing rule and loader beside the APP-769 gate; the gate takes the routing as a third argument |
| `server/src/services/recovery/terminal-blocker-auto-wake.ts` | fork-only (APP-769) | `wakeOwnerManager` on exhaustion and on manager-routed human reasons |
| `server/src/services/attention.ts` | upstream | One extra loader in the existing APP-769 `Promise.all` and one argument on the gate call |
| `server/src/services/decision-retention.ts` | upstream | One loader line and one argument on the existing APP-769 gate call |
| `packages/shared/src/types/issue.ts` | APP-769 fork type | Optional `escalation` on `IssueTerminalBlockerStrandedWakeContext` |
| `packages/adapter-utils/src/server-utils.ts` | APP-769 fork section | Manager variant of the stranded-blocker prompt |
| `server/src/__tests__/attention-service.test.ts`, `issue-terminal-blocker-auto-wake.test.ts`, `server/src/services/terminal-blocker-auto-wake-gate.test.ts`, `packages/adapter-utils/src/server-utils.test.ts` | tests | Feed and badge suppression, manager wake once per fingerprint, retention agreement, prompt |

### Collapse intermediate blocker chains and bound manager-escalation SLA (APP-5695)

Extends the APP-769 / APP-2066 terminal-blocker gate so each stalled root blocker emits at most one Board card and manager-routed blockers cannot stall silently forever:

- `hasUnresolvedUpstreamTerminalBlocker` in `attention-source-eligibility.ts` suppresses intermediate `blocked-owner:` cards in both `attention.ts` and `decision-retention.ts` whenever `terminalBlockerIssueId && terminalBlockerIssueId !== issue.id`, collapsing multi-hop chains onto the single root card (and suppressing duplicate `blocker:<id>` when a leaf `blocked-owner:` or collapsed `cancelled-blocker:` card already represents that root).
- Checkpoint `1aadbd1962a8`: the collapse goes through `blockedOwnerCollapsesOntoRoot`, which suppresses the `blocked-owner:` card only when the root is stranded and the viewer can read it, so a root card can stand in for it. Behind a live blocking tree, or a root the viewer cannot read (a private blocker), there is no root card, so the human owner keeps their own card with the blocker redacted. This is what upstream's `attention-current-cards.test.ts` view=mine privacy case expects. `decision-retention.ts` applies the same rule and checks the root with `canReadDecisionSource`.
- `loadTerminalBlockerRouting`, `terminalBlockerRoutesToBoard`, and `terminalBlockerAutoWakeWhyNow` bound manager suppression with `PAPERCLIP_BLOCKER_MANAGER_ESCALATION_SLA_MS` (default 24h) after `issue.terminal_blocker_manager_escalation` for the current stall fingerprint. Once the SLA expires with no status change, reassignment, or live run/wake, one collapsed `blocker:<terminalIssueId>` card surfaces naming `"Blocks N tasks"` and the manager-escalation age; progress or reassignment changes the stall fingerprint and re-suppresses immediately.
- `blockedWorkCountMap` runs for visible blocker cards in `summaryOnly: true` (non-`countsOnly`) reads too (and respects `readCondition`), keeping `"Blocks N tasks"`, `blockedTaskCount`, and badge counts consistent across full feed, `summaryOnly`, and `decision-retention.ts`. No schema change.

### Multi-hop manager reporting chain and non-assignee escalation dispatch/tool authorization (APP-2322)

Completes the remaining APP-2322 requirements on top of APP-2066 and APP-5695:

- `reachableManager` and `loadTerminalBlockerRouting` (`server/src/services/attention-source-eligibility.ts`) walk up the `agents.reportsTo` chain to the first invokable manager with on-demand wakes enabled, skipping paused/terminated/errored/`pending_approval` or wake-disabled managers and stopping on cycles, self-links, missing rows, or cross-company boundaries (matching `addAgentChainCandidates` in `issue-graph-liveness.ts`).
- `verifyTerminalBlockerManagerWake` (`attention-source-eligibility.ts`) authorizes non-assignee manager escalation wakes against the durable system-created `agent_wakeup_requests` receipt (`issue_terminal_blocker_stranded:manager:<issueId>:<fingerprint>`), requiring exact fingerprint match before dispatch (`run-dispatch/domain/policy.ts`, `run-dispatch/adapters/postgres.ts`) so moved/reassigned/closed blockers drop stale manager wakes cleanly while live ones are no longer cancelled by `issue_assignee_changed` or `issue_review_participant_changed`.
- Manager escalation runs never take `issues.executionRunId` or auto-checkout (`heartbeat/queue.ts`, `heartbeat.ts`), are skipped by `legacyCandidates` lock adoption so a newly reassigned engineer's wake is never deferred behind a running manager escalation run, and can read context, comment, and call `reassign_task` on the stalled blocker through `PaperclipRunnerToolAuthority` without holding the execution lock. Compatible with already-queued previous-release manager wakes without any schema or migration change.

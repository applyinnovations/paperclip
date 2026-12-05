# Stalled agent-owned terminal blockers go to the owner's manager; blockers that block nothing get no board card

- Branch: `APP-2066-attention-suppress-agent-owned-and-zero-impact-terminal-blocker_attention-cards`
- Upstream status: Not offered; depends on `app-769-build-app-761-auto-wake-stranded-agent-owned-terminal-blockers-before-surfacing-blocker-attention.md`, which is not upstream
- Disposition: keep-minimal

Extends `app-769-…-before-surfacing-blocker-attention.md`. An audit (APP-2031) found 115 of 119 terminal-blocker `blocker_attention` cards were for agent-owned blockers, and 38 said "Blocks 0 tasks and needs human attention."

One rule, `terminalBlockerRoutesToBoard` in `attention-source-eligibility.ts`, now decides who hears about a stranded terminal blocker. The Inbox feed, its `summaryOnly` badge count and decision retention all apply it through `terminalBlockerRequiresAttention`, using routing facts from `loadTerminalBlockerRouting`:

- user-assigned: board card, as before (even when it blocks nothing);
- blocks no open, visible task: no card;
- agent-owned, and the owner's manager (`agents.reportsTo`) can take a wake: no card. The APP-761 sweep wakes the manager once per stall fingerprint, after the owner's two auto-wakes are used up or straight away when the owner cannot take a wake (paused, errored, wake-on-demand off, or a status an owner wake does not move). Key: `issue_terminal_blocker_stranded:manager:<issueId>:<fingerprint>`. It is not an owner-attempt key, and it uses the same `oncePerIdempotencyKey` admission and owner state guard;
- agent-owned with no reachable manager (a root agent, or a paused or terminated manager): board card, as before. The board is that agent's manager;
- unassigned: board card, as before.

The human `unblockDescriptor` card (`blocked-owner:`) and the cancelled-blocker cards are unchanged. The manager's wake prompt says which report owns the blocker and why the manager is being asked. If the manager cannot read the blocker, the wake is withheld and logged (`terminal_blocker_manager_escalation_unreadable`). No schema change.

## Footprint (`keep-minimal`)

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/attention-source-eligibility.ts` | APP-769 fork section | Routing rule and loader beside the APP-769 gate; the gate takes the routing as a third argument |
| `server/src/services/recovery/terminal-blocker-auto-wake.ts` | fork-only (APP-769) | `wakeOwnerManager` on exhaustion and on manager-routed human reasons |
| `server/src/services/attention.ts` | upstream | One extra loader in the existing APP-769 `Promise.all` and one argument on the gate call |
| `server/src/services/decision-retention.ts` | upstream | One loader line and one argument on the existing APP-769 gate call |
| `packages/shared/src/types/issue.ts` | APP-769 fork type | Optional `escalation` on `IssueTerminalBlockerStrandedWakeContext` |
| `packages/adapter-utils/src/server-utils.ts` | APP-769 fork section | Manager variant of the stranded-blocker prompt |
| `server/src/__tests__/attention-service.test.ts`, `issue-terminal-blocker-auto-wake.test.ts`, `server/src/services/terminal-blocker-auto-wake-gate.test.ts`, `packages/adapter-utils/src/server-utils.test.ts` | tests | Feed and badge suppression, manager wake once per fingerprint, retention agreement, prompt |

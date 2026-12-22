# Blocked roots name their wake target: `unblockDescriptor.wakeTarget`, prose-only self-wait guard, and dead-root metrics

- Branch: `APP-6686-build-unblockdescriptor-wake-targets-prose-wait-guard-and-dead-root-metrics-paperclip`, `fix/qualification-f415a7f` ([#431](https://github.com/applyinnovations/paperclip/pull/431)), `APP-8009-build-eliminate-orphaned-failed-run-blocked-roots-false-blockingtreelive-true-on-0-blocker-roots-stuck-user-ass` ([PR for APP-8009](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-8009-build-eliminate-orphaned-failed-run-blocked-roots-false-blockingtreelive-true-on-0-blocker-roots-stuck-user-ass)) ([#506](https://github.com/applyinnovations/paperclip/pull/506))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic blocked-issue liveness behaviour with no deployment knowledge; additive optional field in an existing jsonb column

A blocked issue whose `unblockDescriptor` waited on an external GitHub issue or
pull request was read as a wait with no target, because recovery only looked at
blockers, monitors, interactions, approvals and execution stages. An agent could
also block itself on prose ("sweep follow-ups") that names nothing that will
ever wake it, and the issue aged silently.

- `IssueUnblockDescriptor` gains an optional `wakeTarget` (`github_issue`,
  `github_pr`, `routine`, `monitor`), stored inside the existing
  `issues.unblock_descriptor` jsonb column. No migration.
- `server/src/services/unblock-wake-target.ts` resolves a descriptor's wake
  target: the structured `wakeTarget` when valid, else a GitHub issue/PR URL,
  `owner/repo#N`, or `repo#N` beside a GitHub/provider mention in `action`.
  Its reference patterns are shared verbatim with the metrics SQL.
- Disposition repair (`dispositionRepairDurablePathReason`) and the recovery
  sweep (`hasPersistedDurableWaitPath`) treat a GitHub target or an active
  same-company routine as a durable wait (`external_wake_target` /
  `routine_handoff`), so it is not recorded as `deliberate_wait_without_target`.
- `PATCH /api/issues/:id` rejects (422) an agent entering or rewriting a
  self-owned block with no open blocker, pending interaction/approval, monitor,
  or wake target, and a routine target that is not active in the company.
  Board/user writes and system paths are unchanged.
- `blockerAttention` gains `hasWakeTarget` and `wakeTargetKind`;
  A root with no open edges requires running work, a scheduled retry or a future monitor for live coverage.
- New gauges `paperclip_blocked_roots_without_wake_target` and
  `paperclip_blocked_roots_without_wake_target_oldest_seconds`
  (`company_id`, `company`) from one extra query in the cached snapshot, plus a
  debounced `blocked_roots_without_wake_target_burst` warn log (once per 30
  minutes per company, or at once when the set of roots grows).
  `paperclip_issues_blocked_by_attention` is unchanged.

The issue monitor normalizes its timestamp during validation. Public MCP
discovery and API search now render the input schema so that this transform
cannot break the tool catalog. The issue detail fixture includes both
`hasWakeTarget` and `wakeTargetKind`. The CI test map covers the catalog
and the exact response when the corresponding sources change.

## Blocked roots without a recovery path

The stranded assignment worker also checks blocked agent tasks. It records a
source-scoped recovery action for an orphaned failed run and requests one
repair from the assignee for a week-old wait without a target. The existing
graph worker returns user-assigned dependents to todo after the last blocker
finishes and its workspace is ready. Both paths recheck holds under lock.

An agent create or PATCH naming a human without a pending human request
or open dependency gets 422. Evidence does not grant permission to name another unblock owner.
The wake-less gauge excludes active and escalated holds for every owner.
These checks need the server's transaction, admission and attention queries.
No plugin hook controls them. No migration is required.

## Footprint

| File | Kind | What |
| --- | --- | --- |
| `server/src/__tests__/issue-blocker-attention.test.ts` | upstream test file | The single-query BFS parity test passes roots that carry `unblockDescriptor` and `monitorNextCheckAt`, as attention callers do, so `readBlockedRootWakeTargetKinds` adds no read and the fast path stays one SQL query |

## Checkpoint `1aadbd1962a8` (APP-8149)

- Upstream's pre-probe (`issue-blocker-attention-probe.ts`) resolves zero-edge roots in one query. It now also returns `has_live_path`, using the same `liveBlockedRootCondition` as `liveBlockedRootIds`, so a stale queued wake no longer covers a root and the fast path needs no extra read. Wake-target diagnostics run on both the fast path and the full path.
- Upstream batches recovery readiness in `disposition-repair.ts` (`readActiveRecoveryReadinessBatch`). A blocked-root escalation passes `wakesRequestedAfter`, so only a wake requested after it counts as a new source path, as `sourceHasNewPathOutsideRecoveryAction` did.
- `issue-blocker-attention.test.ts`: the zero-edge probe case passes roots carrying their descriptor and monitor. The single-query BFS case leaves the one bounded live-root read out of its count.

Checkpoint `1aadbd1962a8` (APP-8149). issue-summaries-routes.test.ts now checks that a queued assignment alone leaves a blocked root needing attention, alongside the running and stale cases.

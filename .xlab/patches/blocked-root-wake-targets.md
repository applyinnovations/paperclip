# Blocked roots name their wake target: `unblockDescriptor.wakeTarget`, prose-only self-wait guard, and dead-root metrics

- Branch: `APP-6686-build-unblockdescriptor-wake-targets-prose-wait-guard-and-dead-root-metrics-paperclip`, `fix/qualification-f415a7f` ([#431](https://github.com/applyinnovations/paperclip/pull/431))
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
  `blockingTreeLive` is unchanged.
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

## Footprint

| File | Kind | What |
| --- | --- | --- |
| `server/src/__tests__/issue-blocker-attention.test.ts` | upstream test file | The single-query BFS parity test passes roots that carry `unblockDescriptor` and `monitorNextCheckAt`, as attention callers do, so `readBlockedRootWakeTargetKinds` adds no read and the fast path stays one SQL query |

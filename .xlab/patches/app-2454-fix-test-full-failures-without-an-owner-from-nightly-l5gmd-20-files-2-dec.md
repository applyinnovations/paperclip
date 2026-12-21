# Test-full fixes from nightly `test-full-l5gmd`, group 1 (APP-2454)

- Branch: `APP-2454-fix-test-full-failures-without-an-owner-from-nightly-l5gmd-20-files-2-dec` ([#289](https://github.com/applyinnovations/paperclip/pull/289))
- Upstream status: Not yet offered. The pi-local stdout line-buffering fix is a generic upstream candidate; the rest are test determinism fixes for fork-carried work queues.
- Disposition: keep-minimal

The nightly `test-full-l5gmd` (2 Dec, xlab `e3740912`) failed in lane 1 on files that wall-clock budgets made flaky under CPU contention, plus one real product bug. Group 1 covers the delivery-work and adapter-accounting files:

- `packages/adapters/pi-local/src/server/execute.ts` (product bug): stdout line buffering re-split the whole buffer on every chunk, so cost was quadratic in line length (about 4 s of CPU for one 9 MiB line). It now scans only the new chunk. `adapter-cost-failure-paths` gets a chunk-boundary test.
- `approval-queue-seeding-work`: an optional `pageSize` (default 100, unchanged in production) lets the page-boundary tests use a small page, so the sweep no longer overruns the 15 s budget and runs into teardown.
- `chat-native-progress-work`: same approach with an optional `batchSize`.
- `native-workspace-export-recovery`: an optional `discoveryPageSize` (default 100) so the retry test covers several pages with a few notices instead of 103.
- `status-card-evaluation-work` test: the clock is frozen while the saved-deadline ordering is checked.
- `skill-source-sync-work` and `native-workspace-export-retry` tests wait on the idle-work settle event (`server/src/__tests__/helpers/settled-work.ts`) instead of `vi.waitFor`'s 1 s real-time budget.

## Footprint (`keep-minimal`)

| File | Kind | Why it stays |
| --- | --- | --- |
| `packages/adapters/pi-local/src/server/execute.ts` | product fix | In place, see below. Offer upstream; drop on intake once upstream has a linear line splitter |
| `server/src/services/approval-queue-seeding-work.ts`, `chat-native-progress-work.ts`, `native-runtime/native-workspace-export-recovery.ts` | fork work queues | Optional page/batch size parameter with the production default unchanged |
| `server/src/__tests__/helpers/settled-work.ts` and the six test files | tests | Deterministic waits instead of wall-clock budgets |

### Why the pi fix stays inside upstream `execute`

The defect is in `bufferedOnLog`, a closure that upstream defines inside `execute()`. It owns the closure variable `stdoutBuffer` and is passed straight into `createUsageCheckpointLog`. No seam can reach it:

- A wrapper around `ctx.onLog` from outside `execute` runs after `bufferedOnLog`, so every chunk still goes through the quadratic re-split.
- An extracted helper in a new file still needs the same lines in `execute` replaced by a call, plus the closure state passed in. The upstream hunk stays the same size or grows, and the new file adds a second place to keep in step.
- An env flag that keeps the old splitter has no use. The new splitter emits the same lines, and the old one is only slower.

The edit replaces 3 lines inside the existing closure with 10 (7 of them code and 3 a comment), and the function signature and call sites are unchanged. That is the smallest footprint for this fix, so it is `keep-minimal` and not `decouple-plugin`. Its lifecycle is `upstream-pr` once offered: drop the patch when upstream takes a linear splitter.

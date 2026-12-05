# Test-full fixes from nightly `test-full-l5gmd`, group 2 (APP-3526): tailnet detection on every `loadConfig()`, drain-based heartbeat run waits

- Branch: `APP-3526-fix-l5gmd-heartbeat-run-wait-test-failures-group-2`
- PR: [applyinnovations/paperclip#298](https://github.com/applyinnovations/paperclip/pull/298)
- Upstream status: The `config.ts` fix is upstream's own commit `1d52436bf8` ([paperclipai/paperclip#20843](https://github.com/paperclipai/paperclip/pull/20843)), cherry-picked ahead of the next checkpoint. The test edits are not yet offered
- Disposition: drop-on-upstream

The nightly `test-full-l5gmd` (2 Dec, xlab `e3740912`) failed five heartbeat tests (groups 1 and 3: `app-2454-…md`, `app-3489-…md`). Each failure was a wall-clock wait or the 15 s test budget overrunning on a CPU-starved lane:

| File | Nightly failure |
| --- | --- |
| `heartbeat-workspace-busy` | "hands the workspace to three waiting siblings…": `Test timed out in 15000ms` |
| `heartbeat-dependency-scheduling` | "keeps blocked descendants idle…": `Test timed out in 15000ms` |
| `heartbeat-worktree-suppression` | "still creates live-plane assignment runs…": the 5 s poll (100 × 50 ms) gave up at `status=running` |
| `heartbeat-plugin-environment` | "inherits the instance default environment…": `vi.waitFor` 5 s, `expected 'running' to be 'succeeded'` |
| `heartbeat-process-recovery` | "fences adapter registration while an earlier no-owner agent pause…": `vi.waitFor` 1 s default, `expected false to be true` |
| `heartbeat-runtime-skills` | two tests: the 5 s run-status deadline and the 15 s budget |

## What changed

- `server/src/config.ts` (product bug, upstream's fix): `loadConfig()` ran `tailscale ip -4` through `execFileSync` on every call, and `getStorageService()` calls it on every use (APP-3427). A CPU profile of the three-siblings test showed 2.0 s of its 8 s on-CPU time in that synchronous spawn, with the event loop blocked for all of it. Upstream's `1d52436bf8` detects the address only when the bind reads it, once per process. It is cherry-picked with `-x` and its regression test and benchmark; the only conflict was context (our `parseStrictBooleanEnv` next to the new cache variable).
- `heartbeat-workspace-busy`, `heartbeat-dependency-scheduling`: the mock adapters left each finished task `in_progress` with no disposition, so recovery scheduled an owner `issue_disposition_repair` run (and a retry of it) after every successful run, and each test's drains waited for those too. The adapters now close the task, as a real run would and as another test in `heartbeat-dependency-scheduling` already did. Only the runs each test is about remain: three-siblings went from 14-30 s to 6-13 s, blocked-descendants from 8-15 s to about 5 s, on a 4-CPU sandbox at load 35-50.
- `heartbeat-runtime-skills`, `heartbeat-worktree-suppression`, `heartbeat-plugin-environment`, `heartbeat-dependency-scheduling`: run-status deadlines (5 s loops, `vi.waitFor` with 5-10 s, `waitForCondition` with 3-10 s, `waitForRunExecutionDrain`'s 5 s default) are replaced by `waitForRunToSettle` (new fork-only `server/src/__tests__/helpers/run-settle.ts`), which waits on `drainActiveRunExecutions()`, or by a direct drain. A run that never settles still fails at the test's own timeout.
- `heartbeat-process-recovery`: the two flag waits become promises the mock resolves where it sets the flag, and the lock-wait poll no longer has `vi.waitFor`'s 1 s default.
- `heartbeat-workspace-busy`: the 5 s `expect.poll` on the agent's status is a drain and a direct read; the failure-report poll waits on `waitForPendingRunFailureReports()`.

No timeout was raised.

## Footprint

| File | Upstream? | Why it stays |
| --- | --- | --- |
| `server/src/config.ts`, `server/src/__tests__/config-tailnet-bind-detection.test.ts`, `server/scripts/benchmark-config-load.ts`, `doc/DEVELOPING.md` | yes | Upstream's commit, byte for byte apart from the `config.ts` context. The next checkpoint brings the same lines and drops it |
| `heartbeat-runtime-skills`, `heartbeat-worktree-suppression`, `heartbeat-plugin-environment`, `heartbeat-dependency-scheduling` tests | yes (tests) | The failing cases are upstream's own and unchanged upstream at `master`. The edits replace their wait helpers and keep every assertion, apart from the worktree test's `lastRunId === runId` poll condition: that run is followed by an `issue_review_path_lost` run, so after a full drain the runtime state rightly points at the follow-up |
| `heartbeat-workspace-busy`, `heartbeat-process-recovery` tests, `helpers/run-settle.ts` | no | Fork-only files; no upstream footprint |

Drop the `config.ts` rows on the checkpoint that contains `1d52436bf8`. Offer the test edits upstream after merge; take upstream's version of those tests if it changes them first.

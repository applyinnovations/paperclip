# Test-full fixes from nightly `test-full-l5gmd`, group 2 (APP-3526): drain-based heartbeat run waits and mock adapters that close their task

- Branch: `APP-3526-fix-l5gmd-heartbeat-run-wait-test-failures-group-2`
- PR: [applyinnovations/paperclip#298](https://github.com/applyinnovations/paperclip/pull/298)
- Upstream status: Not yet offered; the edits to upstream's four test files are generic and are to be offered upstream after merge
- Disposition: keep-minimal

The nightly `test-full-l5gmd` (2 Dec, xlab `e3740912`) failed group 2 heartbeat tests (groups 1 and 3: `app-2454-…md`, `app-3489-…md`). Each failure was a wall-clock wait or the 15 s test budget overrunning on a CPU-starved lane. The product cause found on the way (a synchronous `tailscale` spawn in `loadConfig()`) is upstream's fix ([paperclipai/paperclip#20843](https://github.com/paperclipai/paperclip/pull/20843), `1d52436bf8`). xlab carried it as a cherry-pick until the APP-1766 checkpoint, which contains it.

| File | Nightly failure |
| --- | --- |
| `heartbeat-workspace-busy` | "hands the workspace to three waiting siblings…": `Test timed out in 15000ms` |
| `heartbeat-dependency-scheduling` | "keeps blocked descendants idle…": `Test timed out in 15000ms` |
| `heartbeat-worktree-suppression` | "still creates live-plane assignment runs…": the 5 s poll (100 × 50 ms) gave up at `status=running` |
| `heartbeat-plugin-environment` | "inherits the instance default environment…": `vi.waitFor` 5 s, `expected 'running' to be 'succeeded'` |
| `heartbeat-process-recovery` | "fences adapter registration while an earlier no-owner agent pause…": `vi.waitFor` 1 s default, `expected false to be true` |
| `heartbeat-runtime-skills` | two tests: the 5 s run-status deadline and the 15 s budget |

## What changed

- `heartbeat-workspace-busy`, `heartbeat-dependency-scheduling`: the mock adapters left each finished task `in_progress` with no disposition, so recovery scheduled an owner `issue_disposition_repair` run (and a retry of it) after every successful run, and each test's drains waited for those too. The adapters now close the task, as a real run would and as another test in `heartbeat-dependency-scheduling` already did. Only the runs each test is about remain: three-siblings went from 14-30 s to 6-13 s, blocked-descendants from 8-15 s to about 5 s, on a 4-CPU sandbox at load 35-50.
- `heartbeat-runtime-skills`, `heartbeat-worktree-suppression`, `heartbeat-plugin-environment`, `heartbeat-dependency-scheduling`: run-status deadlines (5 s loops, `vi.waitFor` with 5-10 s, `waitForCondition` with 3-10 s, `waitForRunExecutionDrain`'s 5 s default) are replaced by `waitForRunToSettle` (new fork-only `server/src/__tests__/helpers/run-settle.ts`), or by a direct drain. The helper returns only after the run is terminal and `drainActiveRunExecutions()` has returned after that read, because the terminal status is written before the completion side effects (issue release and recovery, session state). `helpers/run-settle.test.ts` checks this with a controlled drain. A run that never settles still fails at the test's own timeout.
- `heartbeat-process-recovery`: the two flag waits become promises the mock resolves where it sets the flag, and the lock-wait poll no longer has `vi.waitFor`'s 1 s default.
- `heartbeat-workspace-busy`: the 5 s `expect.poll` on the agent's status is a drain and a direct read; the failure-report poll waits on `waitForPendingRunFailureReports()`.

No timeout was raised.

## Footprint

| File | Upstream? | Why it stays |
| --- | --- | --- |
| `heartbeat-runtime-skills`, `heartbeat-worktree-suppression`, `heartbeat-plugin-environment`, `heartbeat-dependency-scheduling` tests | yes (upstream test files) | See "Why `keep-minimal` inside upstream tests" |
| `heartbeat-workspace-busy`, `heartbeat-process-recovery` tests, `helpers/run-settle.ts`, `helpers/run-settle.test.ts` | no | Fork-only files; no upstream footprint |

### Why `keep-minimal` inside upstream tests

The failing cases are upstream's own tests, unchanged at upstream `master`, and no upstream change replaces their waits. A seam cannot fix them:

- The defect is the wait inside each test body (a wall-clock deadline). A fork-only file can only add tests. To move the fix out, we would have to copy the four upstream tests into fork files and skip or delete the originals. That is a larger edit to the same upstream files, and the copies would drift from upstream.
- CI-environment fixes go in `.xlab/ci.sh`, but these tests fail because of their deadlines on a loaded lane, not because the environment differs from upstream's runner.

So the edits stay minimal and in place. They change the wait calls and add one import of the fork-only helper per file. `heartbeat-dependency-scheduling` also has its mock adapter close the task in the blocked-descendants case (two `issues` updates), which is the test-data fix described above. Every assertion is kept, apart from the worktree test's `lastRunId === runId` poll condition: that run is followed by an `issue_review_path_lost` run, so after a full drain the runtime state rightly points at the follow-up, and the test still asserts that follow-up run exists.

**Removal:** offer the four upstream test edits upstream (with `run-settle.ts`) after merge. If upstream takes them or changes those tests first, take upstream's version at the checkpoint and delete those rows.

## Checkpoint `master@f91e05406d0c` (APP-1766, paperclip#255)

- **Tailnet cherry-pick dropped.** Upstream `f91e054` contains `1d52436bf8`, so, following the cherry-pick record's own removal rule, every file in it takes upstream's side and `app-3526-tailnet-bind-detection-upstream-cherry-pick.md` is deleted. `config.ts`, the regression test and the benchmark were already upstream's in the checkpoint tree. `doc/DEVELOPING.md` stays the checkpoint's (upstream's restructured file).
- **`heartbeat-workspace-busy` is gone.** Upstream pruned this suite in #22831 (`4553c2396b`), so its edits go with it.
- **`heartbeat-process-recovery` is now upstream's.** Upstream split the suite into `heartbeat-process-recovery.helper.ts` plus `-part-1`…`-part-4` files. The "fences adapter registration" edit applies unchanged to the same case in the helper. That row is now an edit to an upstream test file, under the same `keep-minimal` reasoning as the other four.

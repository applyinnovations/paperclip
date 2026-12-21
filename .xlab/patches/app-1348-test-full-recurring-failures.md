# Recurring `test-full` failures in test subprocesses and fixtures

- Branch: `APP-1348-fix-test-full-failures-that-recur-across-runs-5-files-failed-in-mpg79-and-2d5zs` ([#176](https://github.com/applyinnovations/paperclip/pull/176)) · [APP-7865 PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-7865-build-fix-execute-test-ts-1000ms-vi-waitfor-timeout-tar-cleanup-race-and-mockimplementationonce-leak-paperclip)
- Upstream status: Not offered. The original two test files are unchanged from upstream checkpoint `f91e05406`, so the same failures exist upstream; candidates to offer.
- Disposition: keep-minimal

Test-only (APP-1348). The other three files originally fixed in #176 were resolved on `xlab` in checkpoint #255 (`f91e05406`, APP-1766) and were dropped during rebase: `deferred-execution-receipt-work.test.ts` (upstream #22880), `heartbeat-runtime-services.test.ts` (deleted by upstream #22831), and `native-session-resume.test.ts` (fixed in `6ccbb936`; upstream fixed it at checkpoint `1aadbd1962a8`, so that record was removed). The former `app-1348-test-full-drop-on-upstream.md` record had nothing left to carry and was removed.

- `test-postgres-command`: the wrapper got a private `TMPDIR`, so it rebuilt the embedded-Postgres template (initdb and every migration) inside its 30 s readiness window. It now shares the template cache, warmed in `beforeAll`, checks that its own cluster directory is gone, and includes the wrapper's output in the `done` assertion so a failure shows its cause. The earlier `/bin/ps` ENOENT environment cause in CI is already fixed on `xlab` (APP-3474, `.xlab/ci.sh`).
- `muse-client-contract.py`: the fixture replaces `fsync` with a no-op. About 2,000 real `fsync` calls waited on CI disk contention from embedded PostgreSQL clusters running alongside the shard.

Checkpoint `1aadbd1962a8` (APP-8149): `issue-review-attention.test.ts` expects the review-attention plan to read active runs through `heartbeat_runs_company_active_status_created_idx`. `heartbeat_runs_agent_active_status_idx` has the same partial predicate and, on the test's near-empty table, the same cost (7.94 against 7.95), so the planner can pick either. Upstream's own tree fails the same way. The case now accepts either live-status partial index.

APP-7865 fixes a similar race in the ACPX sandbox tests. Workspace staging can exceed the one-second listener wait. The tests now allow ten seconds, latch loss and release the stream gate even on assertion failure, and wait for the run before deleting the workspace. Resetting both bridge spies after each test discards unused overrides. The cancellation deadline stays at 25 ms.

## Footprint (`keep-minimal`)

Each upstream edit corrects an existing regression case or its fixture in place. A seam can't replace these edits. A separate fork test file or helper would add a second copy of the case and leave upstream's original running in the same shard, still failing. Vitest `setupFiles` apply to every file in the project, not to one case. None of these edits touches product code.

| File | Kind | Why it stays inline |
| --- | --- | --- |
| `packages/db/src/test-postgres-command.test.ts` | upstream | The fault is in the case's own spawn env (the private `TMPDIR`), so the fix has to go there. The `beforeAll` warm-up must run in this file's worker before its two cases. A `setupFiles` entry would build a template for every db test file. The import block gains `beforeAll` and two existing exports of `test-embedded-postgres.ts`. |
| `server/src/__tests__/fixtures/muse-client-contract.py` | upstream | The fixture loads the client under test. The `fsync` stub has to be set in that process before the client module loads. Five lines, no import change. |
| `packages/adapter-utils/src/acpx-engine/execute.test.ts` | upstream | Only this fixture owns the loss latch, stream gate and bridge spies. A global timeout cannot release the gate or drain the run. |
| `server/src/__tests__/issue-review-attention.test.ts` | upstream | The plan assertion is in the case itself. A seam would leave upstream's assertion running and still failing on the planner tie. |

We can retire this record when upstream includes all three fixes. If upstream fixes them differently first, take upstream's version at intake.

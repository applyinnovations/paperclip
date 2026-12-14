# Recurring `test-full` failures in `test-postgres-command` and `muse-client-contract`

- Branch: `APP-1348-fix-test-full-failures-that-recur-across-runs-5-files-failed-in-mpg79-and-2d5zs` ([#176](https://github.com/applyinnovations/paperclip/pull/176))
- Upstream status: Not offered. Both upstream test files below are unchanged from upstream checkpoint `f91e05406`, so the same failures exist upstream; candidates to offer.
- Disposition: keep-minimal

Test-only (APP-1348). The other three files originally fixed in #176 were resolved on `xlab` in checkpoint #255 (`f91e05406`, APP-1766) and were dropped during rebase: `deferred-execution-receipt-work.test.ts` (upstream #22880), `heartbeat-runtime-services.test.ts` (deleted by upstream #22831), and `native-session-resume.test.ts` (fixed in `6ccbb936`, `.xlab/patches/native-session-resume-archived-authority-epochs.md`). The former `app-1348-test-full-drop-on-upstream.md` record had nothing left to carry and was removed.

- `test-postgres-command`: the wrapper got a private `TMPDIR`, so it rebuilt the embedded-Postgres template (initdb and every migration) inside its 30 s readiness window. It now shares the template cache, warmed in `beforeAll`, checks that its own cluster directory is gone, and includes the wrapper's output in the `done` assertion so a failure shows its cause. The earlier `/bin/ps` ENOENT environment cause in CI is already fixed on `xlab` (APP-3474, `.xlab/ci.sh`).
- `muse-client-contract.py`: the fixture replaces `fsync` with a no-op. About 2,000 real `fsync` calls waited on CI disk contention from embedded PostgreSQL clusters running alongside the shard.

## Footprint (`keep-minimal`)

Each upstream edit corrects an existing regression case or its fixture in place. A seam can't replace these edits. A separate fork test file or helper would add a second copy of the case and leave upstream's original running in the same shard, still failing. Vitest `setupFiles` apply to every file in the project, not to one case. None of these edits touches product code.

| File | Kind | Why it stays inline |
| --- | --- | --- |
| `packages/db/src/test-postgres-command.test.ts` | upstream | The fault is in the case's own spawn env (the private `TMPDIR`), so the fix has to go there. The `beforeAll` warm-up must run in this file's worker before its two cases. A `setupFiles` entry would build a template for every db test file. The import block gains `beforeAll` and two existing exports of `test-embedded-postgres.ts`. |
| `server/src/__tests__/fixtures/muse-client-contract.py` | upstream | The fixture loads the client under test. The `fsync` stub has to be set in that process before the client module loads. Five lines, no import change. |

Offering the two upstream edits upstream would retire this record. If upstream fixes them differently first, take upstream's version at intake.

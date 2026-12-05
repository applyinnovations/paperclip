# Five `test-full` files that failed in two nightly runs pass inside their shards

- Branch: `APP-1348-fix-test-full-failures-that-recur-across-runs-5-files-failed-in-mpg79-and-2d5zs` ([#176](https://github.com/applyinnovations/paperclip/pull/176))
- Upstream status: Not offered. The three upstream test files below are byte-identical to upstream `master` (`bf49fce70`, or the same stale assertion there for `native-session-resume`), so the same failures exist upstream; candidates to offer.
- Disposition: keep-minimal

Test-only (APP-1348). The other two files the issue fixed, `deferred-execution-receipt-work` and `heartbeat-runtime-services`, are in `app-1348-test-full-drop-on-upstream.md`.

- `test-postgres-command`: the wrapper got a private `TMPDIR`, so it rebuilt the embedded-Postgres template (initdb and every migration) inside its 30 s readiness window. It now shares the template cache, warmed in `beforeAll`, and checks that its own cluster directory is gone.
- `native-session-resume`: the damaged epoch's archive moves into `continuity-breaks/<x>/authority-epochs` with the continuity break (upstream #19373 put `authority-epochs` in `NATIVE_CONTINUITY_STATE_ENTRIES`). The test reads it there and asserts the root holds none. The case needs the real `paperclip-runnerd`, so it fails only where that binary is built.
- `muse-client-contract.py`: the fixture replaces `fsync` with a no-op. About 2,000 calls waited on CI disk contention.
- The `test-postgres-command` SIGTERM/SIGINT failure in CI also had an environment cause: the nixos/nix image had only `/bin/sh`, and the wrapper polls `/bin/ps` to see its process group stop. `xlab` now links the toolchain into `/bin` itself (APP-3474, `.xlab/ci.sh`), so this patch carries no CI change. The `done` assertion keeps the wrapper's output so a failure shows its cause.

## Footprint (`keep-minimal`)

Each upstream edit corrects an existing regression case or its fixture in place. A seam can't replace these edits. A separate fork test file or helper would add a second copy of the case and leave upstream's original running in the same shard, still failing. Vitest `setupFiles` apply to every file in the project, not to one case. None of these edits touches product code.

| File | Kind | Why it stays inline |
| --- | --- | --- |
| `packages/db/src/test-postgres-command.test.ts` | upstream | The fault is in the case's own spawn env (the private `TMPDIR`), so the fix has to go there. The `beforeAll` warm-up must run in this file's worker before its two cases. A `setupFiles` entry would build a template for every db test file. The import block gains `beforeAll` and two existing exports of `test-embedded-postgres.ts`. |
| `server/src/services/native-runtime/native-session-resume.test.ts` | upstream | The case asserts the archived epoch at a path the product no longer uses. The fix is a corrected assertion inside that case, and the case's fixture setup (real runnerd, damaged epoch) can't be shared without copying ~150 lines. |
| `server/src/__tests__/fixtures/muse-client-contract.py` | upstream | The fixture loads the client under test. The `fsync` stub has to be set in that process before the client module loads. Five lines, no import change. |

Offering the three upstream edits upstream would retire this record. If upstream fixes them differently first, take upstream's version at intake.

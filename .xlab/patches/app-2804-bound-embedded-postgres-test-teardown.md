# Bounded embedded-Postgres teardown for heartbeat test suites (`closeTestDatabase`)

- Branch: `APP-2804-bound-embedded-postgres-afterall-teardown-in-heartbeat-test-suites` ([#270](https://github.com/applyinnovations/paperclip/pull/270)); `APP-3056-move-server-src-__tests__-suites-onto-closetestdatabase-teardown`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — test-only generic helper (`closeTestDatabase`) and its adoption across server suites; offer as one upstream PR, drop when upstream bounds test teardown itself
- Review-by: 2027-03-14

`test-affected` failed after every test had passed. The 30 s `hookTimeout` tripped in the embedded-Postgres `afterAll` of the heartbeat suites (APP-2798). Those suites closed their client with a bare `$client.end()`. In postgres.js that waits for every connection to finish, so one connection still busy (a query from fire-and-forget work, an open LISTEN) held teardown open. `cleanup()` could not rescue it, because its own bounded `end({ timeout: 1 })` on the same client returns the first, unbounded close.

This is a test-only change, with no product or schema change:

- `closeTestDatabase(db, database)` in `packages/db/src/test-embedded-postgres.ts` (exported from `@paperclipai/db` and the server test helper) closes the suite client with `end({ timeout: 1 })` and then always runs `cleanup()`. That stops the cluster and removes its data directory. An error from either step is rethrown.
- Every `server/src/services/heartbeat/*.test.ts` `afterAll` now calls it. The in-test probe clients in `run-state` and `upgrade-readiness` close with a bounded timeout.
- A disposable test cluster (one whose data directory is removed next) now stops with an immediate shutdown at once, through the new `discard()` on `ownTestPostgres` in `packages/db/src/test-postgres-owner.ts`. A fast shutdown writes a shutdown checkpoint first. With every test written to it, that checkpoint did not finish in the 5 s fast-shutdown window on a loaded runner, so teardown paid 5 s and then fell back to an immediate shutdown anyway. The checkpoint I/O also slowed the data-directory removal. The bounded client close alone did not fix CI: `test-affected-m8z9b` still timed out in `run-completion.test.ts`'s `afterAll`. Template publishing still uses a clean, fast shutdown.
- A suite's own cluster directory is now removed in the background, through `discardTestDirInBackground` in the fork-owned `packages/db/src/test-dir-discard.ts`. One call site in `startEmbeddedPostgresTestDatabase`'s `cleanup` uses it. It renames the stopped cluster's directory, which is instant, then a detached `rm -rf`, found on PATH, deletes it. On Windows, or when the rename or spawn fails, it deletes in place as before. If `rm` can't be started (the nix CI image has no `/bin/rm`), the spawn's asynchronous `error` starts an in-process delete that the suite doesn't wait for, so the directory is never leaked; `test-affected-x2xgl` failed on the first version, which spawned `/bin/rm` and ignored that error. Why: every test in `run-completion.test.ts` runs `truncate table companies … cascade`, which gives each truncated table and index a new relation file. Postgres only unlinks the old files at the next checkpoint, and an immediate shutdown runs none. So the suite (180 tests) ends with about 416,000 files under `base/`, against 3,800 in the template. Deleting them took 25–47 s at load average ~70, past the 30 s `hookTimeout`, after every test had passed. This failed `test-affected-c2gdt` and `test-affected-x6h2j` on the checkpoint PR (#255, APP-1766). Measured locally: client close 14 ms, cluster stop 76 ms, delete 47 s. With the background delete the suite passes under the 30 s limit, and the directory is gone about 15 s after the run.
- The background delete is for suite teardown only. A process that exits right after `cleanup()` passes `removeDataDirInBackground: false` (a new field on `EmbeddedPostgresTestDatabaseOptions`) and deletes in place, as upstream does. The one caller is upstream's `test:postgres` wrapper (`packages/db/src/test-postgres-command.ts`, one argument on its start call). Why: its upstream test `test-postgres-command.test.ts` checks that no `paperclip-test-command-*` entry is left once the wrapper exits, and the detached `rm` had not finished, which failed `pr-test-full-47qzz` and `test-affected-f27cx` on #255 (APP-1766). A one-shot process has no hook timeout to protect.
- Tests: `packages/db/src/test-database-teardown.test.ts`, `packages/db/src/test-postgres-owner.test.ts`, `packages/db/src/test-dir-discard.test.ts`.

## Why `keep-minimal`

It adds a helper next to upstream's `startEmbeddedPostgresTestDatabase`, a background directory delete in its own file, a stop mode in the test cluster owner, and replaces one line in each heartbeat suite's teardown. The other server suites with a bare `end()` are left to APP-2857. At checkpoint f91e05406d0c upstream pruned four of the suites #270 touched (`agent-status`, `environment-selection`, `remote-workspace-source`, `run-lifecycle`, #22831), so their edits were dropped with them. Upstream's own suites added by the checkpoint (`reattach-phase`, `upgrade-readiness-header-memo`, `environment-selection-allowed-sandbox-providers`, `__tests__/run-control-fixtures.ts`) keep upstream's bare close and are left to APP-2857 too, so this patch stays out of further upstream test files. Offer it upstream together with that wider adoption, and drop this record if upstream bounds test teardown itself.

## Folded follow-up records

These records extended this change's own carried code and could not ship or drop without it, so they are one logical carried change (APP-6890). Their text is kept as it was; their branches and PRs are on the `Branch:` line above.

### Bounded embedded-Postgres teardown across `server/src/__tests__` (`closeTestDatabase`)

Folded from `app-3056-server-tests-bounded-teardown.md` (APP-6890). Former upstream status: Not yet offered; generic, upstream candidate (offer together with `app-2804-bound-embedded-postgres-test-teardown.md`) Former disposition: `keep-minimal`.

Part of APP-2857. APP-2804 (#270) added `closeTestDatabase(db, database)` and moved only the heartbeat suites onto it. Every other server suite still closed its client with a bare `$client.end()`, which waits for every connection to finish. One busy connection (fire-and-forget work, an open LISTEN) then holds `afterAll` until vitest's 30 s `hookTimeout` fails a file whose tests all passed.

This is a test-only change, with no product or schema change:

- Each suite `afterAll` under `server/src/__tests__/` (including the shared `afterAll` in `helpers/issue-queued-comments-harness.ts` and `chat-channels/harness.ts`) that ran `$client.end()` and then `cleanup()` now calls `closeTestDatabase(db, database)`. Suites that kept only the `cleanup` function (`stopDb`, `cleanup`) now keep the database handle instead.
- Extra clients that a test opens and closes itself (probe, lock and fixture clients) now close with `end({ timeout: 1 })`, as #270 did for the heartbeat probe clients.
- Process and fixture helpers that are not suite teardown (`quota-credential-process.ts`, `recovery-postgres-fixture.ts`, `native-restart-fixture.ts`) are unchanged.

#### Why `keep-minimal`

It changes one teardown line in each suite and adds one import specifier, with no new seams. Drop this record, and take upstream's files, if upstream bounds test teardown itself.

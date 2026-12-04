# Bounded embedded-Postgres teardown for heartbeat test suites (`closeTestDatabase`)

- Branch: `APP-2804-bound-embedded-postgres-afterall-teardown-in-heartbeat-test-suites` ([#270](https://github.com/applyinnovations/paperclip/pull/270))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

`test-affected` failed after every test had passed. The 30 s `hookTimeout` tripped in the embedded-Postgres `afterAll` of the heartbeat suites (APP-2798). Those suites closed their client with a bare `$client.end()`. In postgres.js that waits for every connection to finish, so one connection still busy (a query from fire-and-forget work, an open LISTEN) held teardown open. `cleanup()` could not rescue it, because its own bounded `end({ timeout: 1 })` on the same client returns the first, unbounded close.

This is a test-only change, with no product or schema change:

- `closeTestDatabase(db, database)` in `packages/db/src/test-embedded-postgres.ts` (exported from `@paperclipai/db` and the server test helper) closes the suite client with `end({ timeout: 1 })` and then always runs `cleanup()`. That stops the cluster and removes its data directory. An error from either step is rethrown.
- Every `server/src/services/heartbeat/*.test.ts` `afterAll` now calls it. The in-test probe clients in `run-state` and `upgrade-readiness` close with a bounded timeout.
- A disposable test cluster (one whose data directory is removed next) now stops with an immediate shutdown at once, through the new `discard()` on `ownTestPostgres` in `packages/db/src/test-postgres-owner.ts`. A fast shutdown writes a shutdown checkpoint first. With every test written to it, that checkpoint did not finish in the 5 s fast-shutdown window on a loaded runner, so teardown paid 5 s and then fell back to an immediate shutdown anyway. The checkpoint I/O also slowed the data-directory removal. The bounded client close alone did not fix CI: `test-affected-m8z9b` still timed out in `run-completion.test.ts`'s `afterAll`. Template publishing still uses a clean, fast shutdown.
- Tests: `packages/db/src/test-database-teardown.test.ts`, `packages/db/src/test-postgres-owner.test.ts`.

## Why `keep-minimal`

It adds a helper next to upstream's `startEmbeddedPostgresTestDatabase`, a stop mode in the test cluster owner, and replaces one line in each heartbeat suite's teardown. The other server suites with a bare `end()` are left to APP-2857. At checkpoint f91e05406d0c upstream pruned four of the suites #270 touched (`agent-status`, `environment-selection`, `remote-workspace-source`, `run-lifecycle`, #22831), so their edits were dropped with them. Upstream's own suites added by the checkpoint (`reattach-phase`, `upgrade-readiness-header-memo`, `environment-selection-allowed-sandbox-providers`, `__tests__/run-control-fixtures.ts`) keep upstream's bare close and are left to APP-2857 too, so this patch stays out of further upstream test files. Offer it upstream together with that wider adoption, and drop this record if upstream bounds test teardown itself.

# Bounded embedded-Postgres teardown for heartbeat test suites (`closeTestDatabase`)

- Branch: `APP-2804-bound-embedded-postgres-afterall-teardown-in-heartbeat-test-suites` ([#270](https://github.com/applyinnovations/paperclip/pull/270))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

`test-affected` failed after every test had passed. The 30 s `hookTimeout` tripped in the embedded-Postgres `afterAll` of the heartbeat suites (APP-2798). Those suites closed their client with a bare `$client.end()`. In postgres.js that waits for every connection to finish, so one connection still busy (a query from fire-and-forget work, an open LISTEN) held teardown open. `cleanup()` could not rescue it, because its own bounded `end({ timeout: 1 })` on the same client returns the first, unbounded close.

This is a test-only change, with no product or schema change:

- `closeTestDatabase(db, database)` in `packages/db/src/test-embedded-postgres.ts` (exported from `@paperclipai/db` and the server test helper) closes the suite client with `end({ timeout: 1 })` and then always runs `cleanup()`. That stops the cluster and removes its data directory. An error from either step is rethrown.
- Every `server/src/services/heartbeat/*.test.ts` `afterAll` now calls it. The in-test probe clients in `run-state` and `upgrade-readiness` close with a bounded timeout.
- Tests: `packages/db/src/test-database-teardown.test.ts`.

## Why `keep-minimal`

It adds a helper next to upstream's `startEmbeddedPostgresTestDatabase` and replaces one line in each heartbeat suite's teardown. The other server suites with a bare `end()` are left to APP-2857. Offer it upstream together with that wider adoption, and drop this record if upstream bounds test teardown itself.

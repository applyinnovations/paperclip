# Bounded embedded-Postgres teardown across `server/src/__tests__` (`closeTestDatabase`)

- Branch: `APP-3056-move-server-src-__tests__-suites-onto-closetestdatabase-teardown`
- Upstream status: Not yet offered; generic, upstream candidate (offer together with `app-2804-bound-embedded-postgres-test-teardown.md`)
- Disposition: keep-minimal

Part of APP-2857. APP-2804 (#270) added `closeTestDatabase(db, database)` and moved only the heartbeat suites onto it. Every other server suite still closed its client with a bare `$client.end()`, which waits for every connection to finish. One busy connection (fire-and-forget work, an open LISTEN) then holds `afterAll` until vitest's 30 s `hookTimeout` fails a file whose tests all passed.

This is a test-only change, with no product or schema change:

- Each suite `afterAll` under `server/src/__tests__/` (including the shared `afterAll` in `helpers/issue-queued-comments-harness.ts` and `chat-channels/harness.ts`) that ran `$client.end()` and then `cleanup()` now calls `closeTestDatabase(db, database)`. Suites that kept only the `cleanup` function (`stopDb`, `cleanup`) now keep the database handle instead.
- Extra clients that a test opens and closes itself (probe, lock and fixture clients) now close with `end({ timeout: 1 })`, as #270 did for the heartbeat probe clients.
- Process and fixture helpers that are not suite teardown (`quota-credential-process.ts`, `recovery-postgres-fixture.ts`, `native-restart-fixture.ts`) are unchanged.

## Why `keep-minimal`

It changes one teardown line in each suite and adds one import specifier, with no new seams. Drop this record, and take upstream's files, if upstream bounds test teardown itself.

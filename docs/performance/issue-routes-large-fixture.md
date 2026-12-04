# Issue routes on a production-sized company

`server/src/__tests__/issue-routes-large-fixture-cost.test.ts` checks the
three issue routes that agents call through the 10 s sandbox bridge:

- `GET /api/companies/:id/issues` (default page, 500 rows)
- `GET /api/companies/:id/issues?q=queue&limit=5` (free-text search)
- `GET /api/issues/:id` (detail)

Each route is called as an agent (with a running heartbeat run) and as a board
user.

## Fixture

The fixture has the size of the production company where these routes timed
out on 2–3 Dec 2026 (production had 3,370 issues, 15.5k comments and 118k
`activity_log` rows):

| Table | Rows |
|---|---|
| `issues` (with parents and `blocks` relations) | 3,400 |
| `issue_comments` | 17,000 |
| `activity_log` | ~145,000 |
| `heartbeat_runs` | 13,600 |
| `issue_recovery_actions` | 17,000 |
| `documents` / `issue_documents` | 2,600 |

Text comes from a deterministic word function, so plans and buffer counts
repeat from run to run. Seeding and the 7 tests take about 110 s.

## What the test asserts

For each route, after one warm-up call, three calls with the server response
cache cleared:

1. **JIT guard.** No `SELECT` statement of the route may be eligible for JIT:
   the session must have `jit=off`, or the statement's planner cost must be
   under `jit_above_cost`. CI Postgres has no LLVM, so this is the check that
   catches JIT there. The list statements cost 0.5–1.8 million, far above the
   default `jit_above_cost` of 100,000. The test also fails if `EXPLAIN`
   reports a `JIT` section.
2. **Shared-buffer budget.** The sum of shared buffers (hit + read) over the
   route's statements, from `EXPLAIN (ANALYZE, BUFFERS)`. This count does not
   depend on host speed, so a plan that starts to scan a growing table fails
   even on a fast runner. Budgets are about 3× the measured value: default page
   200,000 (measured 53–74k), `q=` 320,000 (76–139k), detail 1,000 (176–275).
3. **Wall-clock budget.** Best of three calls: 3 s for the list routes, 1.5 s
   for detail. This is a backstop for a slow or shared CI runner, well under
   the 10 s bridge timeout. The buffer budget is the precise check.

The test runs in `test-affected` on the pull request that adds or changes it,
and in the nightly full suite. Pull requests that change the issue
routes, the issue service or the database client also run it.

## Commands

Embedded Postgres (what CI runs):

```sh
cd server
pnpm exec vitest run src/__tests__/issue-routes-large-fixture-cost.test.ts
```

PostgreSQL 18 with LLVM JIT (the CloudNativePG image has it). Keep the data
directory out of the sandbox `/tmp`:

```sh
PG=$(nix build --no-link --print-out-paths nixpkgs#postgresql_18_jit)/bin
D=$PWD/.paperclip-runtime/pgjit
$PG/initdb -D $D -U postgres --auth=trust
$PG/pg_ctl -D $D -o "-p 55432 -k $D -c listen_addresses=127.0.0.1" -l $D.log start
$PG/psql -h 127.0.0.1 -p 55432 -U postgres -c "create database cost_test"
cd server
export PAPERCLIP_ISSUE_ROUTE_COST_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:55432/cost_test
DATABASE_JIT=false pnpm exec vitest run src/__tests__/issue-routes-large-fixture-cost.test.ts  # passes
DATABASE_JIT=true  pnpm exec vitest run src/__tests__/issue-routes-large-fixture-cost.test.ts  # fails: the regression
```

The external database must end in `_test`. The test truncates `companies`
before and after it runs.

## Results (4 Dec 2026, one sandbox, 3 calls per route)

The embedded column covers two runs. Wall-clock time doubled in the second run
because the sandbox was busier; shared buffers changed by less than 0.2%.

| Route | Actor | Embedded PG, `jit=off` | PG 18.7 LLVM, `jit=off` | PG 18.7 LLVM, `jit=on` |
|---|---|---|---|---|
| Default page | agent | 545–1,268 ms | 652–824 ms | **4.1–5.8 s** |
| Default page | board | 351–801 ms | 406–669 ms | **3.7–4.4 s** |
| `q=queue&limit=5` | agent | 682–1,344 ms | 1.17–1.42 s | **17.2–23.2 s** |
| `q=queue&limit=5` | board | 567–1,015 ms | 1.46–1.61 s | **10.5–14.5 s** |
| Detail | agent | 72–266 ms | 97–161 ms | 100–111 ms |
| Detail | board | 67–248 ms | 183–332 ms | 65–74 ms |

With `jit=on`, the JIT guard failed for the default page and `q=` (one
statement each was JIT-compiled), and their wall-clock budgets failed. The
`q=` timings match the 10.8 s bridge timeout seen in production. Detail
statements cost at most 338, so JIT does not apply to them.

## Not yet established

- **Detail route.** The fixture does not reproduce the 8.6–9.6 s production
  detail timings (it takes 65–332 ms here, JIT on or off). The production
  `Server-Timing` showed every phase slow at once, which points to load on the
  3-core primary (including JIT compiles of list queries) and not to one
  detail statement. Confirm after deploy with the slow-statement log
  (deployments#783).
- **Under 1 s.** With JIT off, the default page takes 0.35–1.27 s and `q=`
  takes 0.57–1.61 s on this fixture, depending on host load. Neither is
  reliably well under 1 s. Faster list and
  search queries need query changes, which this change does not make.

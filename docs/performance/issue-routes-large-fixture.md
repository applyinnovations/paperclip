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
repeat from run to run. Seeding and the 7 tests take 60–110 s.

## What the test asserts

For each route, after one warm-up call, three calls (`ISSUE_ROUTE_COST_SAMPLES`
to take more) with the server response cache cleared:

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
3. **SQL budget.** The summed `EXPLAIN ANALYZE` execution time of the route's
   statements: default page 750 ms (measured 141–203 ms), `q=` 2 s
   (500–703 ms), detail 250 ms (2–3 ms). This holds the default page to its
   "well under 1 s" target with room for a slower CI runner, and leaves out
   Node and supertest overhead.
4. **Wall-clock budget.** Best of the timed calls: 3 s for the list routes,
   1.5 s for detail. This is a backstop for a slow or shared CI runner, well
   under the 10 s bridge timeout. The buffer budget is the precise check.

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

`ISSUE_ROUTE_COST_SAMPLES=10` records ten timed calls per route.
`ISSUE_ROUTE_COST_PROFILE=1` prints the cost, buffers and execution time of
each statement; `ISSUE_ROUTE_COST_PROFILE=plans` also prints its
`EXPLAIN (ANALYZE, BUFFERS)` plan.

The external database must end in `_test`. The test truncates `companies`
before and after it runs.

## Results (4 Dec 2026, 08:02–08:07 UTC, one sandbox)

The sandbox had 4 CPUs and a load average of 9.7–13 during these runs, so the
wall-clock numbers include contention. `sqlMs` is the SQL budget value from the
last timed call.

| Route | Actor | Embedded PG, `jit=off` (3 calls) | PG 18.7 LLVM, `jit=off` (10 calls) | PG 18.7 LLVM, `jit=on` (3 calls) |
|---|---|---|---|---|
| Default page | agent | 343–466 ms, sql 203 ms | **236–364 ms**, sql 149 ms | 3.23–3.50 s, sql 3.35 s |
| Default page | board | 298–309 ms, sql 189 ms | **231–302 ms**, sql 141 ms | 2.43–2.45 s, sql 2.28 s |
| `q=queue&limit=5` | agent | 584–639 ms, sql 572 ms | 660–718 ms, sql 703 ms | 8.95–10.03 s, sql 9.20 s |
| `q=queue&limit=5` | board | 500–549 ms, sql 500 ms | 593–641 ms, sql 624 ms | 6.64–6.96 s, sql 6.78 s |
| Detail | agent | 73–78 ms, sql 3 ms | 50–66 ms, sql 2 ms | 55–59 ms, sql 2 ms |
| Detail | board | 66–70 ms, sql 3 ms | 43–54 ms, sql 2 ms | 53–59 ms, sql 2 ms |

With `jit=on`, the JIT guard, the SQL budget and the wall-clock budget fail for
the default page and `q=` (4 of 7 tests). The `q=` timings match the 10.8 s
bridge timeout seen in production. Detail statements cost at most 338, so JIT
does not apply to them.

An earlier run on the same day, on a busier sandbox, measured the default page
at 0.35–1.27 s (embedded) and 0.41–0.82 s (LLVM, `jit=off`). Its shared buffers
were the same within 0.2%, so the difference was host load, not the plan.

A later embedded run (08:26 UTC, `ISSUE_ROUTE_COST_SAMPLES=5`, load average
38–40 on 4 CPUs) passed 7/7: default page 375–516 ms (agent, sql 230 ms) and
591–956 ms (board, sql 343 ms); `q=` 632–763 ms (sql 585–768 ms); detail
82–265 ms (sql 4–8 ms). Even at ten times the CPU count in load, the default
page's SQL stayed under half of its 750 ms budget.

### Default page with `jit=off`: where the time goes

One statement, the page query itself, takes 100–150 ms of the 141–203 ms of SQL.
The other 32 statements (labels, runs, last activity, blocker and review
attention for the 500 rows) take under 20 ms each. `EXPLAIN (ANALYZE, BUFFERS)`
of the page query, agent actor, PG 18.7 LLVM, `jit=off`:

```text
Limit  (cost=1668298.13..1832568.69 rows=501 width=1332) (actual time=116.975..118.784 rows=501.00 loops=1)
  Buffers: shared hit=48358
  ->  Result  (cost=1668298.13..1945689.14 rows=846 width=1332) (actual time=116.974..118.742 rows=501.00 loops=1)
        ->  Sort  (cost=1668298.13..1668300.24 rows=846 width=1332) (actual time=116.922..117.015 rows=501.00 loops=1)
              Sort Key: (CASE issues.priority ... END), (GREATEST(issues.updated_at, COALESCE((SubPlan 25), ...), COALESCE((SubPlan 27), ...))) DESC, issues.updated_at DESC, issues.id DESC
              Sort Method: top-N heapsort  Memory: 3471kB
              ->  Nested Loop Semi Join  (cost=0.00..1668256.99 rows=846 width=1332) (actual time=0.241..106.873 rows=3400.00 loops=1)
                    ->  Seq Scan on issues  (cost=0.00..1662853.48 rows=846 width=1381) (actual time=0.169..44.882 rows=3400.00 loops=1)
                          Filter: (... AND EXISTS(SubPlan 51) AND EXISTS(SubPlan 60) AND ((SubPlan 42) IS DISTINCT FROM 'waiting'::text))
Planning Time: 6.405 ms
Execution Time: 119.230 ms
```

The sequential scan reads the company's 3,400 issues once (22.7k buffers). Each
row runs index lookups for privacy (SubPlans 51 and 60), the external
conversation state (SubPlan 42, no rows here) and the last comment and activity
times used by the sort (SubPlans 25 and 27). These cost 15–35 µs per row and
grow linearly with the company's visible issues. No step scans
`activity_log`, `issue_comments` or `heartbeat_runs` sequentially.

The planner cost (1.5–1.8 million) is mostly the per-row subplan estimates,
which is why every LLVM JIT threshold applies. The rows actually executed are
cheap: with JIT off the statement takes about 120 ms, and with JIT on
compilation adds 2–3 s per call.

## Not yet established

- **Detail route in production.** The fixture does not reproduce the
  8.6–9.6 s production detail timings (43–78 ms here, JIT on or off; its
  statements cost at most 338, below `jit_above_cost`). The production
  `Server-Timing` showed every phase slow at once, which points to load on the
  3-core primary, which included JIT compiles of the list queries. That is a
  hypothesis. Confirm after deploy with the slow-statement log
  (deployments#783) and the server log check in APP-2256.

# Run task search with PostgreSQL JIT off (`withTaskSearchJitDisabled`)

- Branch: `APP-2968-make-free-text-issue-search-return-within-the-sandbox-bridge-budget` ([#281](https://github.com/applyinnovations/paperclip/pull/281))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

Every free-text issue search from an agent sandbox took 10-17 s and failed at the sandbox bridge's 10 s budget (APP-2968). Execution was not the cost. The search statement (`taskSearchCtes`) has hundreds of expressions. For an agent reader, the correlated subplans of the per-actor privacy predicate push its estimated cost to about 680k. That is past `jit_inline_above_cost` and `jit_optimize_above_cost` (500k). Our PostgreSQL 18 (the CloudNativePG image) has LLVM JIT. So every search compiled about 950 functions (`Optimization 8758 ms, Emission 7943 ms`) before a scan that takes about 60 ms. A quoted term or an identifier turns fuzzy matching off and keeps the cost under the threshold, so those searches stayed fast. Embedded PostgreSQL has no JIT, so local runs and CI did not show the problem.

- `server/src/services/task-search.ts`: `withTaskSearchJitDisabled(db, run)` runs `run` in a transaction that starts with `SET LOCAL jit = off`. `SET LOCAL` works through transaction-mode poolers (Supavisor, PgBouncer). A connection startup parameter or a session `SET` would not.
- `server/src/services/issues.ts` (`list`): when `q` is set, the page query is built on, and runs in, that transaction. The other list queries do not change.
- `server/src/services/company-search.ts` (`search`): the result statement runs in that transaction.
- Tests: `server/src/__tests__/task-search-quality.test.ts` asserts that both search paths run with JIT off for an agent reader. The opt-in scale benchmark (`SEARCH_EVAL_SCALE=1`) adds an agent-reader engine and a 2 s p95 budget. It accepts `SEARCH_EVAL_DATABASE_URL` so that it can run against a server with JIT.

## Why `upstream-pr`

The cause is upstream's search SQL on any PostgreSQL build with JIT. The change is a small helper and the two upstream call sites. Offer it upstream, and drop this record when upstream runs search without JIT, or when the search statement's estimated cost stays under the JIT thresholds.

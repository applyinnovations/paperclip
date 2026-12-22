# Turn off PostgreSQL JIT for Paperclip's database sessions

- Branch: `APP-2256-get-api-companies-id-issues-default-page-and-get-api-issues-id-take-9-10-s-on-the-grown-paperclip-db` ([#271](https://github.com/applyinnovations/paperclip/pull/271)); `APP-2968-make-free-text-issue-search-return-within-the-sandbox-bridge-budget` ([#281](https://github.com/applyinnovations/paperclip/pull/281)); `APP-4741-task-search-still-exceeds-the-2-s-production-sandbox-acceptance-target-after-281` ([#536](https://github.com/applyinnovations/paperclip/pull/536))
- Upstream status: Not yet offered; generic upstream candidate (any deployment on a PostgreSQL build with LLVM JIT is affected)
- Disposition: upstream-pr — one generic seam (`DATABASE_JIT` startup parameter plus `runTaskSearchStatement`'s `SET LOCAL jit = off`); offer together, drop if upstream sets `jit` itself
- Review-by: 2027-03-14

The issue list and detail queries are wide, with many correlated sub-queries, so their planner cost passes PostgreSQL's `jit_above_cost`, `jit_inline_above_cost` and `jit_optimize_above_cost` even on a few thousand rows, and a server built with LLVM (such as the CloudNativePG image) compiles each one on every call. On a 3,400-issue fixture against PostgreSQL 18 with JIT, `GET /api/companies/:id/issues?limit=5` took 5.2 s with `jit=on` and 0.4 s with `jit=off`. `createDb` in `packages/db/src/client.ts` now sends `jit=off` as a startup parameter on its pools (`DEFAULT_DATABASE_JIT`); `DATABASE_JIT=true` sends `jit=on` instead. The option goes through the existing `databaseClientOptionsFromEnv` / `resolveDatabaseClientOptions` path, so the change is one option field, one env read and one startup parameter. Drop this record if upstream sets `jit` itself or documents turning it off on the server.

Regression check: `server/src/__tests__/issue-routes-large-fixture-cost.test.ts` calls the default issue page, `q=` search and issue detail routes on a production-sized company (3,400 issues). It fails when a route statement would be JIT-compiled, or when a route goes over its shared-buffer or wall-clock budget. `.xlab/ci-test-map.txt` runs it on pull requests that change `server/src/routes/issues.ts`, `server/src/services/issues.ts` or `packages/db/src/client.ts`. Commands and results, including a PostgreSQL 18 LLVM run where `DATABASE_JIT=true` makes it fail, are in `docs/performance/issue-routes-large-fixture.md`. The test and the doc are new files; upstream can take them with the client change.

## Folded follow-up records

These records extended this change's own carried code and could not ship or drop without it, so they are one logical carried change (APP-6890). Their text is kept as it was; their branches and PRs are on the `Branch:` line above.

### Run task search with PostgreSQL JIT off (`runTaskSearchStatement`)

Folded from `app-2968-task-search-jit-off.md` (APP-6890). Former upstream status: Not yet offered; generic, upstream candidate Former disposition: `keep-minimal`.

Every free-text issue search from an agent sandbox took 10-17 s and failed at the sandbox bridge's 10 s budget (APP-2968). Execution was not the cost. The search statement (`taskSearchCtes`) has hundreds of expressions. For an agent reader, the correlated subplans of the per-actor privacy predicate push its estimated cost to about 680k. That is past `jit_inline_above_cost` and `jit_optimize_above_cost` (500k). Our PostgreSQL 18 (the CloudNativePG image) has LLVM JIT. So every search compiled about 950 functions (`Optimization 8758 ms, Emission 7943 ms`) before a scan that takes about 60 ms. A quoted term or an identifier turns fuzzy matching off and keeps the cost under the threshold, so those searches stayed fast. Embedded PostgreSQL has no JIT, so local runs and CI did not show the problem.

#### Where it lives

- Seam (new files): `server/src/services/task-search-jit.ts` holds `runTaskSearchStatement(db, search, build)`. When `search` is true it runs `build` in a transaction that starts with `SET LOCAL jit = off`; otherwise it calls `build(db)` unchanged. `server/src/__tests__/task-search-jit.test.ts` holds all regression coverage: both search paths run with JIT off (and the session setting is untouched), a list without `q` opens no transaction, and an opt-in scale test (`SEARCH_EVAL_SCALE=1`, optionally `SEARCH_EVAL_DATABASE_URL` for a server with JIT) asserts the agent-reader search plan carries JIT by default and not inside the seam, with a 2 s p95 budget for `bridge`, `callback bridge` and a no-match term. Upstream's `task-search.ts` and `task-search-quality.test.ts` are unchanged.
- Inline in `server/src/services/company-search.ts`: one appended import, and the result statement's `db.execute(...)` becomes `runTaskSearchStatement(db, true, (tx) => tx.execute(...))`.
- Inline in `server/src/services/issues.ts` (`list`): one appended import; the existing page-query lines are wrapped in `const buildPageQuery = (pageDb) => { ... return pageQuery; }` without re-indenting them, `db.select`/`db.selectDistinctOn` become `pageDb.*`, and `await pageQuery` becomes `await runTaskSearchStatement(db, hasSearch, buildPageQuery)`. Lists without `q` run on `db` as before.

#### Why `keep-minimal`

`SET LOCAL` only lasts for the transaction, so the search statement has to be built on the transaction's executor: a drizzle builder made from `db` runs on a pool connection, not on `tx`, and executing it raw through `tx.execute` would drop drizzle's row mapping. The builder is made inside `issueService(db).list`, which exposes no hook for its executor, so the only way in is the two `db.` calls that start it. The lower layers do not fit:

- A session `SET` or a connection startup parameter (`jit=off` in the connection options or `DATABASE_URL`) is rejected or leaked by transaction-mode poolers (Supavisor, PgBouncer, documented in `doc/DATABASE.md`), and would turn JIT off for every statement, not just search.
- Cluster config (CloudNativePG `postgresql.parameters.jit`) would fix only our deployment, and the paperclip database lives in the shared `cnpg-system/default-cluster`, whose other databases would lose JIT too. CloudNativePG's `Database`/managed-role resources have no per-database or per-role settings to scope it.
- Wrapping `db` passed to `issueService` (a proxy or AsyncLocalStorage that swaps the executor) is a larger, harder-to-read change than two renamed calls.

The edit leaves upstream's lines at their original indentation, so an upstream change inside the page query still merges line for line.

Drop this record (`drop-on-upstream`) when upstream runs search without JIT, or when the search statement's estimated cost stays under the JIT thresholds. It is generic: offer it upstream after merge, and switch to `upstream-pr` with the PR link once offered.

#### Checkpoint `f91e05406d0c` (APP-1766)

Upstream's `list` now builds its page in two phases: an optional id-only candidate query for the participation path, then the full-row query (`paginate`, `blocker_attention_roots`). Only the full-row query joins `taskSearchCtes`; the candidate path requires `!hasSearch` and the blocker-roots page never searches. So `buildPageQuery` wraps upstream's full-row statement only (from `issueSource` to `pageQuery`), and `await timePhase("query", async () => pageQuery)` becomes `timePhase("query", async () => runTaskSearchStatement(db, hasSearch, buildPageQuery))`. Upstream's `orderBy`, `paginate` and candidate phase stay as upstream wrote them.

#### Checkpoint `83655e086ff5` review (APP-5370)

Assessed against upstream `#23943`, `#24007`, and fork `app-2256-postgres-jit-off.md`. Upstream search optimizations (`#23943`) and Top-K pruning (`#24007`) do not disable PostgreSQL JIT on `taskSearchCtes`. This patch remains complementary to `app-2256-postgres-jit-off.md`'s pool startup parameter (`jit=off`) by enforcing per-transaction `SET LOCAL jit = off` when `DATABASE_JIT=true` or behind transaction-mode poolers. Keeping `keep-minimal`.

The ordered search path now runs its own candidate-page statement in
`issue-list-candidates.ts`. Apply the same transaction-local setting there
as on the final full-row query. The search test observes both transaction
clients through the PostgreSQL debug callback.

### Bypass recursive privacy walk for open child issues (`APP-4741`)

Follow-up to `#281` (`APP-2968` -> `APP-3227` -> `APP-4741`). Even after upstream `#23943` / `#24007` (bitmask CTEs and Tier 1/2/3 candidate ranking) and `APP-2256` (`DATABASE_JIT=off`), production sandbox free-text searches on common terms (`q=bridge`, `q=callback bridge`, `q=heartbeat`) still suffered linear per-match buffer blowup for agent readers. `EXPLAIN (ANALYZE, BUFFERS)` on production-shaped data (non-null `project_id` and `privacy_parent_issue_id`, matching ~85% of production issues) showed that `openUnrestricted` in `server/src/services/authorization.ts` only short-circuited when `privacy_parent_issue_id IS NULL`. Every open child issue therefore fell through into `WITH RECURSIVE privacy_ancestors` twice (once for the agent, once for `onBehalfOfUserId`), re-fetching both the current `issues` row and its parent row by primary key on every candidate (~88% of Tier-1 `q=bridge` shared buffer hits and ~61% of default-page candidate buffers).

Because `privacy_ancestors` only traverses through private issues or issues in private projects, `server/src/services/authorization.ts` now:

- Extends `openUnrestrictedIssueCondition()` to open tasks whose direct `privacy_parent_issue_id` is neither `private` nor in a `private` project (allowing PostgreSQL to evaluate the check once via a hashed subplan or index lookup instead of per-row recursive CTEs).
- Factors `channelNotPrivate` and `openUnrestricted` once across all principals in `issuePrivacyCondition()` (`agent`, `onBehalfOfUserId`, `authorizingUserId`) using exact boolean factoring.
- Seeds the `privacy_ancestors` recursive base case directly from the outer `issues` row columns instead of re-reading `issues` by primary key.

`server/src/__tests__/authorization-privacy-query.test.ts`, `server/src/__tests__/task-search-jit.test.ts`, and `server/src/__tests__/issue-routes-large-fixture-cost.test.ts` now cover production-shaped child issues with non-null `project_id` and `privacy_parent_issue_id` while preserving the `SET LOCAL jit = off` and `DATABASE_JIT=off` guards. Generic upstream candidate; drop with this record once upstream adopts it.

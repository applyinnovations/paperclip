# Run one company's budget policy writes one at a time in each process

- Branch: `APP-3621-fix-two-upstream-test-full-flakes-budget-policy-write-contention-and-stale-queue-claim-timeout`
- Upstream status: Not yet offered; generic bug fix, upstream candidate
- Disposition: upstream-pr

Every budget policy write for a company takes the same REPEATABLE READ `FOR UPDATE` fence (`fenceBudgetPolicies` in `server/src/services/budgets.ts`). When several writes for one company start at once, each round of retries commits only one of them. Under CPU load on the shared CI node, upstream's `budget-policy-write-contention.test.ts` ("saves every policy when several are written for one company at once", nine writers) used up the 8 accounting retries and one write failed with `40001 could not serialize access`. It failed 1 of 3 runs on both upstream `f91e054` and the fork (`test-full-app1766-bxw8m`, `pr-test-full-l65ds`). A real client saving several policies at once would see the same 503.

`budgetService(db).upsertPolicy` now runs through `runBudgetPolicyWrite(db, companyId, …)`, a promise queue keyed by database handle and company. Within one process, each write for a company starts after the previous one settles, so it takes the fence without contending. Writes for other companies or databases don't wait. A failed write still rejects for its caller and doesn't block the next one. Writers in other processes still meet the fence and fall back to the existing 40001 retry, which is unchanged. No schema or API change.

## Where it lives

- `server/src/services/budget-policy-write-queue.ts` (new, fork-owned) and its unit test `budget-policy-write-queue.test.ts`.
- `server/src/services/budgets.ts`: one import, and `upsertPolicy` wrapped in the queue.

## Why upstream-pr

It's a bug fix in upstream's budget service, not a feature, and there's no seam to put it behind: the wrap sits on upstream's own `upsertPolicy`. The fork carries it until upstream takes an equivalent fix; then drop this record and the new file.

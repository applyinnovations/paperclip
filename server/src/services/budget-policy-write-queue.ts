// Fork-owned (APP-3621, .xlab/patches/budget-policy-write-queue.md).
//
// Budget policy writes for one company all take the same REPEATABLE READ
// `FOR UPDATE` fence (fenceBudgetPolicies). When several are issued at once in
// one process, each round of retries commits only one of them, so on a loaded
// node a burst can exhaust the accounting retry budget and one write fails with
// 40001. Running this process's writes for one company one after another means
// each takes the fence after the previous one commits. Writers in other
// processes still meet the fence and fall back to the existing 40001 retry.
//
// Keyed by database handle and company, so writes for different companies (or
// against different databases) never wait on each other.

const tails = new WeakMap<object, Map<string, Promise<unknown>>>();

export function runBudgetPolicyWrite<T>(db: object, companyId: string, work: () => Promise<T>): Promise<T> {
  let byCompany = tails.get(db);
  if (!byCompany) {
    byCompany = new Map();
    tails.set(db, byCompany);
  }
  const previous = byCompany.get(companyId) ?? Promise.resolve();
  // A failed write must not hold up or fail the next one.
  const result = previous.catch(() => undefined).then(work);
  const tail = result.catch(() => undefined);
  byCompany.set(companyId, tail);
  void tail.then(() => {
    if (byCompany.get(companyId) === tail) byCompany.delete(companyId);
  });
  return result;
}

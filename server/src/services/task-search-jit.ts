import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";

/** The database handle, or the transaction a task search statement runs in. */
export type TaskSearchExecutor = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Runs a statement built on `taskSearchCtes` with PostgreSQL's JIT compiler off,
 * for this transaction only. `build` receives the executor to build (and run)
 * the statement on; when `search` is false it gets `db` and runs as before.
 *
 * The search statement has hundreds of expressions, and the per-actor privacy
 * predicate's correlated subplans push its estimated cost (~680k) past
 * `jit_inline_above_cost` and `jit_optimize_above_cost` (500k). Where the server
 * has LLVM JIT (the default in most packaged PostgreSQL builds), it then
 * compiles ~950 functions for 10-17 s before a scan that takes ~60 ms, so
 * every free-text search took longer than the sandbox bridge budget (APP-2968).
 * `SET LOCAL` works through transaction-mode poolers, where a startup
 * parameter or session `SET` would not.
 */
export async function runTaskSearchStatement<T>(
  db: Db,
  search: boolean,
  build: (executor: TaskSearchExecutor) => PromiseLike<T>,
): Promise<T> {
  if (!search) return build(db);
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL jit = off`);
    return build(tx);
  });
}

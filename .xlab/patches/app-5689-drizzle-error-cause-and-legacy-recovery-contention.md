# Preserve DrizzleQueryError PG cause in Pino logs and retry legacy recovery lock contention (APP-5689)

- Branch: `APP-5689-build-preserve-drizzlequeryerror-pg-cause-in-logs-and-fix-stranded-assignments-recovery-insert-failures`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic Pino error serialization and transient lock retry belong upstream

Production Loki logs for `stranded-assignments` `Delivery reconciliation failed` errors dropped `DrizzleQueryError.cause` (PostgreSQL SQLSTATE, `constraint_name`, `table_name`, `column_name`, `routine`, `severity`, `detail`) because Pino's default `err` serializer omits structured `cause` objects, leaving only `{ type, message, stack, query, params }`. At the same time, `terminalizeLegacyExecution` set `lock_timeout = '1000'` and inserted into `issue_recovery_actions` (acquiring `FOR KEY SHARE` locks on `agents(return_owner_agent_id)` and `companies(company_id)`) without `retryTransientLockContention`, causing `55P03` lock timeouts and `40P01` deadlocks under concurrent `agents FOR UPDATE` writes when invoked from `reconcileStrandedAssignedIssues` and `setRunStatus`.

## Where it lives

- `server/src/middleware/error-serializer.ts` and `server/src/middleware/logger.ts`: custom Pino `err`/`error` serializer (and `pino-http` error serializer) that preserves structured `cause` chains and PostgreSQL driver metadata (including inside `AggregateError.aggregateErrors`) while stripping raw bound SQL `params`/`parameters` and redacting values from PostgreSQL `detail` messages.
- `packages/db/src/client.ts` and `packages/db/src/index.ts`: export `isInOpenTransaction()` backed by the existing `openTransactions` `AsyncLocalStorage`.
- `server/src/services/legacy-execution-recovery.ts` and `server/src/services/heartbeat/run-lifecycle.ts`: wrap top-level `terminalizeLegacyExecution` transactions (and `setRunStatus` legacy terminalization) in `retryTransientLockContention` so transient `55P03`/`40P01`/`40001` contention retries cleanly.
- Tests: `server/src/__tests__/logger-error-serializer.test.ts` and `server/src/__tests__/legacy-execution-recovery-contention.test.ts`.

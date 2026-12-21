export {
  createDb,
  databaseClientOptionsFromEnv,
  type DatabaseClientOptions,
  withDedicatedDbConnection,
  closeDedicatedDbConnections,
  DEDICATED_CONNECTION_IDLE_MAX,
  DEFAULT_DEDICATED_CONNECTION_MAX,
  DEFAULT_DEDICATED_CONNECTION_WAIT_MS,
  DEFAULT_DEDICATED_DB_APPLICATION_NAME,
  dedicatedDbConnectionStats,
  type DedicatedDbConnectionStats,
  type DedicatedDbConnectionOptions,
  preparedStatementStats,
  databaseConnectionBudget,
  PRIVATE_POOL_MAX_CONNECTIONS,
  createOwnedDatabaseListener,
  type OwnedDatabaseListener,
  livenessDb,
  controllerLeaseDb,
  controllerInstanceLeaseDb,
  singleReplicaLeaseDb,
  closeSingleReplicaLeaseDb,
  controllerInstanceLeaseDbWithoutStatementTimeout,
  closeLivenessDb,
  checkpointDb,
  closeCheckpointDb,
  fileStorageDb,
  closeFileStorageDb,
  closeRegisteredClients,
  getPostgresDataDirectory,
  ensurePostgresDatabase,
  resetPostgresDatabase,
  inspectMigrations,
  applyPendingMigrations,
  reconcilePendingMigrationHistory,
  type MigrationState,
  type MigrationHistoryReconcileResult,
  migratePostgresIfEmpty,
  type MigrationBootstrapResult,
  type Db,
  afterTransactionCommit,
  isInOpenTransaction,
} from "./client.js";
export {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  closeTestDatabase,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  TEST_DATABASE_CLIENT_END_TIMEOUT_SECONDS,
  type EmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestSupport,
} from "./test-embedded-postgres.js";
export {
  runDatabaseBackup,
  runDatabaseRestore,
  formatDatabaseBackupResult,
  type BackupRetentionPolicy,
  type RunDatabaseBackupOptions,
  type RunDatabaseBackupResult,
  type RunDatabaseRestoreOptions,
} from "./backup-lib.js";
export {
  createEmbeddedPostgresLogBuffer,
  formatEmbeddedPostgresError,
} from "./embedded-postgres-error.js";
export {
  ensureLinuxSharedLibraryAliases,
  prepareEmbeddedPostgresNativeRuntime,
} from "./embedded-postgres-native.js";
export { loadWithoutEmbeddedPostgresExitHooks } from "./embedded-postgres-lifecycle.js";
export { issueRelations } from "./schema/issue_relations.js";
export { issueReferenceMentions } from "./schema/issue_reference_mentions.js";
export * from "./schema/index.js";

export { databaseWorkScopeKey, primeDatabaseWorkTransactionId, signalDatabaseWork, subscribeDatabaseWork, databaseWorkPending, reconcileDatabaseWork } from "./work-signals.js";
export { withDatabaseOperation } from "./response-capture.js";
export {
  resolveProcessDatabasePoolBudget,
  resolveProcessDatabasePoolMax,
  type PaperclipProcessRole,
  type ProcessDatabasePoolBudget,
  type ProcessDatabasePoolBudgetSource,
} from "./pool-budget.js";
export { databaseStatementCount } from "./statement-count.js";

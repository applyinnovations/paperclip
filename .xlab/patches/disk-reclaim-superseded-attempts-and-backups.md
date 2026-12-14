# Reclaim superseded isolated workspace attempts and closed-issue harness backups under disk pressure

- Branch: `fix/disk-reclaim-superseded-attempts-and-backups`
- Upstream status: Not yet offered; eligible for upstream PR once merged
- Disposition: upstream-pr — generic disk-safety improvement for any self-hosted instance

Fixes two disk-pressure reclamation gaps that allowed full-clone attempt directories and closed-issue failover backups to fill the instance volume even while pressure sweeps ran:

1. Extends `sweepIsolatedWorkspaceAttempts()` with keyset cursor pagination (`after` / `next` / `maxScanned`) and safe reclamation of (a) terminal-issue attempt directories whose `execution_workspaces` rows were left `active` (archiving those rows and unbinding closed issues atomically) and (b) superseded attempt directories on open issues that are no longer bound or selected by any issue and have zero attempt-scoped live runs, leases, finalizations, operations, or runtime services.
2. Adds an optional `closedForMs` retention override to `nativeHarnessBackupExpirationService.tick()` and wires closed-issue harness backup expiration into `reclaimVolumeUnderPressure()` so settled failover backups of closed issues are reclaimed under disk pressure instead of waiting the default multi-day retention window.

Modified files: `server/src/index.ts`, `server/src/services/isolated-task-directory-retention.ts`, `server/src/services/native-runtime/native-harness-backup-expiration.ts`, `server/src/__tests__/isolated-task-directory-retention.test.ts`.

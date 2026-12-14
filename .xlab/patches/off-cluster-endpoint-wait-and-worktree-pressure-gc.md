# Skip cluster-local endpoint waits for off-cluster sandboxes and unblock worktree pressure GC

- Branch: `board/fix-mac-endpoint-wait-and-disk-gc`
- Upstream status: Not yet offered; eligible for upstream PR once verified in production
- Disposition: upstream-pr — generic off-cluster sandbox readiness and disk-pressure safety improvements

Two production fixes:

1. **Off-cluster sandbox endpoint readiness**: `waitForSandboxEndpoints` now skips Kubernetes cluster-internal Service DNS hosts (`*.svc.cluster.local`, `*.cluster.local`, `*.svc`) when the target sandbox is not running inside Kubernetes (`target.providerKey !== "kubernetes"`), while continuing to probe cluster-local Service endpoints from in-cluster Kubernetes sandboxes and continuing to probe non-cluster-local endpoints from all sandboxes. Prevents off-cluster providers (such as `mac-lanes`) that reach Paperclip over the `127.0.0.1` callback bridge from hanging 300s and failing with `runtime_endpoint_unreachable`.
2. **Worktree disk-pressure compaction and eviction**:
   - Adds `removeWorkspaceDirsUnderPressure` (with ENOSPC direct-removal fallback) and `compactIdleWorktreesUnderPressure` wired into `reclaimVolumeUnderPressure` so regenerable gitignored directories (`provider-assets`, `node_modules`, Python/build caches) are reclaimed from idle retained linked worktrees under disk pressure before critical task-directory deletion.
   - Allows safe eviction of linked worktrees with uninitialized (`160000` empty directory) gitlinks across evictable statuses and clean initialized submodules (exact gitlink SHA, zero dirty/untracked/stashed changes) on terminal (`done`/`cancelled`) issue trees, while continuing to refuse dirty or modified submodules with `unsupported_submodules`.
   - Aligns watermark `idleCutoff` consumer eligibility (`gitWorkspaceExpirationBlocker` / `isGitWorkspaceExpirationEligible`) with settled native finalization/recovery semantics so historical `terminal_failure`/`blocked` or stale committed `recovery_state` rows and non-workspace-export escalated actions no longer permanently deadlock watermark eviction, while preserving all live-run, active-finalizer, active-recovery, export-recovery, and pending/failed `environment_leases` protections and recording `consumerBlocker` diagnostics.

Modified files: `packages/adapter-utils/src/sandbox-endpoint-readiness.ts`, `packages/adapter-utils/src/sandbox-endpoint-readiness.test.ts`, `server/src/index.ts`, `server/src/services/workspace-compaction.ts`, `server/src/services/git-workspace-restoration.ts`, `server/src/services/git-workspace-expiration.ts`, `server/src/services/worktree-disk-watermark.ts`, `server/src/services/isolated-task-directory-retention.ts`, `server/src/__tests__/workspace-compaction.test.ts`, `server/src/__tests__/git-workspace-expiration.test.ts`, `server/src/__tests__/worktree-disk-watermark.test.ts`.

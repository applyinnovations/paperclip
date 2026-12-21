# Lock-free fast path in `captureRunIdentity` for non-steered runs

- Branch: `APP-5375-build-lock-free-fast-path-in-capturerunidentity-for-non-steered-runs`
- Upstream status: Not yet offered; generic lock-contention fix, to be offered upstream after merge
- Disposition: upstream-pr
- Review-by: 2027-03-15
- Why-not-Layer-0: `captureRunIdentity` / `captureRunIdentityForPurpose` in `server/src/services/run-identity.ts` is called directly by Core routes and services (`POST /runtime-tools/github/credentials`, `paperclip-runner-tool-authority.ts`, `connection-intents.ts`, `project-tool-context.ts`, `connection-management.ts`, `execution-workspace-repositories.ts`, and others). A Layer-0 plugin, container hook, or deployment config cannot remove unconditional `db.transaction` + `FOR NO KEY UPDATE` row locks inside Core's run-identity lookup path.

Part of APP-3683. Previously, `captureRunIdentityForPurpose` unconditionally opened a database transaction and acquired `FOR NO KEY UPDATE` locks on both `issues` (via `lockIdentityTask`) and `heartbeat_runs` on every call, even when no `pending` steered `run_identity_contexts` row existed. Under high call volume (such as `POST /runtime-tools/github/credentials`), this serialized read-only credential and authorization lookups against `heartbeat_run_events`, `PATCH /issues/:id`, and `execution-status-delivery`.

Changes:
- Added a single-query, non-locking MVCC fast path (`captureRunIdentityFastPath`) in `server/src/services/run-identity.ts`, mirroring `resolveRequestRunIdentity`: reads `heartbeat_runs` (with the caller's read scope projection), validates `assertRunTaskIdentity`, checks `exists (... run_identity_contexts ... status = 'pending')`, and `LEFT JOIN`s the active `run_identity_contexts` row in one consistent snapshot with no transaction and no `FOR NO KEY UPDATE`.
- Preserved the transactional locking slow path (`captureRunIdentityLocked` with `lockIdentityTask` + `FOR NO KEY UPDATE` on `issues` and `heartbeat_runs`) whenever a `pending` steered identity context exists, and routed `resolveRequestRunIdentity` directly to `captureRunIdentityLocked` when `pendingIdentityContext` is already known to be true.
- Added regression tests in `server/src/__tests__/run-identity.test.ts`, `server/src/__tests__/run-identity-projections.test.ts`, and `server/src/__tests__/github-operation-credentials.test.ts` verifying lock-free execution (including under concurrent `FOR UPDATE` locks on `issues` and `heartbeat_runs`), bounded projection sizes on both fast and slow paths, and atomic steering reconciliation. No schema migration.

Checkpoint `1aadbd1962a8`: `resolveRequestRunIdentity` now goes through upstream's `captureRunIdentityWithRetry`. When steering is pending there is one extra non-locking read before the locked path.

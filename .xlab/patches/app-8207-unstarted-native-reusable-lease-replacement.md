# Allow retiring expired paperclip_runner reusable leases that never started native work

- Branch: `APP-8207-don-t-deadlock-paperclip_runner-on-runner_harness_backup_unavailable-when-an-expired-reusable-sandbox-never-sta`
- Upstream status: Generic core bugfix, candidate to upstream (issue APP-8207 / APP-8204)
- Disposition: upstream-pr

When a `paperclip_runner` run on a `reuse_by_environment` sandbox fails during
setup or daemon bootstrap before any native runner process or provider work
starts (for example a remote daemon target mismatch), the lease is parked
without a `nativeHarnessBackup` stamp. Once the provider expires the idle
sandbox, `environment-runtime.ts` unconditionally required a verified backup
before retiring the dead lease or destroying it on release, deadlocking every
subsequent retry on `runner_harness_backup_unavailable`.

Placement: the fail-closed proof lives in a dedicated module,
`server/src/services/native-runtime/native-unstarted-reusable-lease.ts`
(`reusableSandboxNeverStartedNativeWork`), which inspects every
`environment_leases` row sharing `(companyId, providerLeaseId)` and every
associated run and execution-evidence table (`heartbeat_runs`,
`native_run_finalizations`, `heartbeat_run_events`, `native_runner_checkpoints`,
`native_run_results`, `tool_invocations`, `native_harness_backups`). Upstream's
`server/src/services/environment-runtime.ts` (both the expired-lease acquire
guard and the destroy-on-release guard) and
`server/src/services/reusable-sandbox-resume-replacement.ts` each add a single
import and predicate check alongside `verifyRecoverableNativeHarnessBackup`.
Regression tests extend `server/src/__tests__/environment-runtime.test.ts`.

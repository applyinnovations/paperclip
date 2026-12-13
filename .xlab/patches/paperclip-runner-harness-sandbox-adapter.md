# Harness-aware sandbox adapter selection for `paperclip_runner` (APP-6358)

- Branch: `feat/astra-oom-runner`
- Upstream status: Not yet offered; generic mixed-harness sandbox adapter resolution fix, to be offered upstream after merge
- Disposition: upstream-pr

Lifecycle and placement: generic sandbox adapter resolution in `server/src/services/environment-runtime.ts` and `packages/plugins/sandbox-providers/kubernetes/src/adapter-defaults.ts`, with no deployment-specific details and no schema change.

Previously, both the `sandbox` and `plugin` drivers in `server/src/services/environment-runtime.ts` forwarded literal `adapterType: "paperclip_runner"` to `environmentAcquireLease`, regardless of whether the agent was configured to run Codex, Claude (`acpx`/`claude`), Antigravity (`acpx`/`antigravity`), or another harness. On mixed-harness Kubernetes environments whose adapter registry configures separate runtime images and egress rules per harness, all `paperclip_runner` agents were forced onto a single image.

Fix:
- Added `resolveSandboxAdapterType` and `resolveEffectiveSandboxAdapterType` in `server/src/services/environment-runtime.ts`: when `adapterType === "paperclip_runner"`, resolves the agent's harness via `agentHarnessName` (from `input.adapterConfig` or the agent's persisted `adapterConfig`) to a harness-specific sandbox adapter key (`paperclip_runner_codex`, `paperclip_runner_claude`, `paperclip_runner_antigravity`, etc.), includes it in the warm-task lease fingerprint to prevent cross-harness reuse, and passes it to `environmentAcquireLease` in both drivers.
- Updated `getAdapterDefaults` in `packages/plugins/sandbox-providers/kubernetes/src/adapter-defaults.ts` so `paperclip_runner_<harness>` keys match an explicit registry entry first and cleanly fall back to `"paperclip_runner"` when absent, preserving full backwards compatibility with single-entry configurations.
- Updated `reconcileAdapterAvailability` in `server/src/services/adapter-registry-bootstrap.ts` so harness-specific `paperclip_runner_<harness>` entries declared in `PAPERCLIP_ADAPTERS` pass startup validation when `paperclip_runner` is installed (while unknown non-runner adapters and runner harness keys without `paperclip_runner` installed still fail closed).
- Verified `workspace_validation_failed` (`git_worktree_not_reusable`) recovery in `server/src/services/recovery/service.ts` already deduplicates by workspace validation fingerprint and emits a clear stranded notice without looping.
- Added unit tests in `server/src/services/environment-runtime-sandbox-adapter.test.ts`, `server/src/services/adapter-registry-bootstrap.reconcile.test.ts`, and `packages/plugins/sandbox-providers/kubernetes/test/unit/adapter-defaults.test.ts`.

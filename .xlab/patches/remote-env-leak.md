# Server env never reaches remote targets; Kubernetes exec env over stdin

- Branch: `security/remote-env-leak` ([#40](https://github.com/applyinnovations/paperclip/pull/40))
- Upstream status: Reported privately upstream: [GHSA-v726-396j-x5vm](https://github.com/paperclipai/paperclip/security/advisories/GHSA-v726-396j-x5vm) (2026-11-23); PR to follow once the advisory is triaged
- Disposition: upstream-pr — reported privately upstream (GHSA-v726-396j-x5vm); dropped only when upstream ships a fix, with Security Watch and CTO sign-off

Security fix. Adapters built remote command checks, installs and probes from `{ ...process.env, ...adapterEnv }`, so the server's secrets (database URL, auth and signing secrets, provider tokens) reached sandbox pods, and the Kubernetes provider put every env value into the exec argv, which the kube-apiserver audit log records. `sanitizeRemoteExecutionEnv` now drops server-valued entries on every remote branch, the server applies it again where it dispatches remote environment commands, adapters use `adapterExecutionTargetCommandEnv`, and the Kubernetes provider sends env on stdin

Checkpoint `1aadbd1962a8`: in `environment-runtime.ts` `execute()`, upstream's `ownRemoteCommandEnvironment` runs first and the fork's `withoutServerProcessEnv` filter second. Adapters keep the fork's filtered `runtimeEnv` and use upstream's `adapterExecutionTargetSetupEnv` for install and resolve probes. That setup env carries upstream's allowlisted server settings (reviewed in APP-8199).

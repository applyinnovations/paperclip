# Sandbox tool caches off `/tmp` and forwarded through native runner

- Branch: `APP-21-build-move-sandbox-tool-caches-tmpdir-npm-pnpm-store-xdg-cache-onto-the-workspace-volume` ([#170](https://github.com/applyinnovations/paperclip/pull/170))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic sandbox cache preservation and fallback for any remote sandbox environment

Resolves and forwards sandbox tool cache variables (`npm_config_cache`, `npm_config_store_dir`, `XDG_CACHE_HOME`, `GOMODCACHE`, `GOCACHE`, plus container-configured `COREPACK_HOME`, `COREPACK_ENABLE_DOWNLOAD_PROMPT`, `CARGO_HOME`, `npm_config_package_import_method`) once in heartbeat for every remote sandbox target:

1. Explicit operator/agent env always wins.
2. Container-mounted cache directories (non-`/tmp`, writable absolute paths supplied by the sandbox pod spec or admission policy, such as `/cache/*`) are preserved, created if missing, and forwarded into `configuredTaskEnvironment` (`PAPERCLIP_CONFIGURED_ENV_KEYS`) so `paperclip-runnerd`'s `.env_clear()` and driver sanitizers do not strip them.
3. Missing cache keys fall back to `<remoteCwd>/.paperclip-runtime/cache/` (git-ignored and excluded from sync-out and workspace snapshots, mode `0700`), with `npm_config_package_import_method=hardlink` applied only when the pnpm store falls back onto the workspace volume (same filesystem as `node_modules`).
4. `native-session-executor.ts` retains target-owned `XDG_CACHE_HOME` under `homeMode: "preconfigured"` while still stripping controller host paths, `remote-execution-env.ts` treats the tool cache keys as identity/presentation keys so `sanitizeRemoteExecutionEnv` never strips them out from under `PAPERCLIP_CONFIGURED_ENV_KEYS`, and `acpx-engine/execute.ts` keeps applied sandbox tool caches out of the session fingerprint so pre-upgrade sessions still resume. `TMPDIR` stays on `/tmp` (putting it inside the workspace repo breaks `git ls-files --ignored --directory`).

Modified files: `packages/adapter-utils/src/remote-execution-env.ts`, `packages/adapter-utils/src/remote-execution-env.test.ts`, `packages/adapter-utils/src/acpx-engine/execute.ts`, `packages/adapter-utils/src/acpx-engine/execute.test.ts`, `packages/adapter-utils/src/sandbox-managed-runtime.test.ts`, `server/src/services/execution-preparation-timing.ts`, `server/src/services/heartbeat.ts`, `server/src/services/heartbeat/runtime-execution.ts`, `server/src/services/heartbeat/sandbox-tool-caches.ts`, `server/src/services/heartbeat/sandbox-tool-caches.test.ts`, `server/src/services/native-runtime/native-session-executor.ts`, `server/src/services/native-runtime/native-session-executor.test.ts`.

## APP-6459 — Sandbox test workers

The same probe preserves `PAPERCLIP_VITEST_MAX_WORKERS` from adapter `defaultEnv`.
The remote sanitizer keeps explicit values even when the controller has the
same setting. Heartbeat and Runner use one validator for container defaults and
task overrides. The existing configured-key manifest reaches ACPX and native
Codex without adding ambient keys. The controller and runnerd still reserve
`NODE_OPTIONS` for the reasons in `doc/heartbeat-internals.md`.

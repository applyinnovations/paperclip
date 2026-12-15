# Add Codex `cyberAccessProgram` (Daybreak) support

- Branch: `feat/codex-cyber-access-program`
- Upstream status: Not yet submitted upstream; prepare upstream PR against `paperclipai/paperclip`
- Disposition: upstream-pr — generic OpenAI Codex cyber access program support (`standard`, `daybreakBlue`, `daybreakRed`) with no deployment-specific details and no schema migrations
- Review-by: 2027-01-15

Lifecycle and placement: generic Codex adapter, Paperclip Runner TypeScript/Rust protocol, and server configuration support in `packages/adapters/codex-local`, `packages/paperclip-runner`, and `server`.

OpenAI is retiring the `gpt-daybreak-blue-latest` and `gpt-daybreak-red-latest` model aliases on December 18, 2026 in favor of calling a concrete Daybreak-eligible model ID (such as `gpt-6-sol`) with Daybreak enabled explicitly:
- Adds `CODEX_CYBER_ACCESS_PROGRAMS` (`standard`, `daybreakBlue`, `daybreakRed`) and `isCodexCyberAccessProgram` in `packages/adapters/codex-local`.
- Maps `cyberAccessProgram` in `codex_local` CLI execution (`buildCodexExecArgs`) to `-c daybreak=true` (`daybreakBlue` / `daybreakRed`) or `-c daybreak=false` (`standard`), omitting the flag when unset.
- Extends `NativeProviderConfigV5` (`packages/paperclip-runner/src/contracts/native-execution.ts`) with optional `cyberAccessProgram`, keeping saved previous-release V5/V7/V9/V10 runs and launch digests unchanged when unset.
- Forwards `cyberAccessProgram` from `provider-profile.ts` and `native-execution-input.ts` through `CodexAppServerDriver` / `CodexHarnessSession` / `runnerd-codex-transport.ts` to Rust `runner-core` (`provider_backend.rs` and `codex_provider.rs`), which sends `cyberAccessProgram` on Codex `turn/start` requests (preserving existing behavior when unset and rejecting invalid values or non-Codex providers).
- Exposes `cyberAccessProgram` in the `paperclip_runner` Codex config schema (`server/src/adapters/registry.ts`), normalizes it in `packages/adapters/codex-local/src/ui/build-config.ts`, and forwards it in native setup probes (`setup-readiness.ts`).
- Includes the requested program in Codex session fingerprints. Other providers ignore this Codex-only field when deciding whether to reuse a saved session.

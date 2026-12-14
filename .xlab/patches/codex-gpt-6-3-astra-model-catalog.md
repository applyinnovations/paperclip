# Add `gpt-6.3-astra` to Codex model catalog and reasoning efforts (APP-6359)

- Branch: `feat/astra-oom-runner`
- Upstream status: Not yet offered; generic model catalog update following upstream's model-audit pattern, to be offered upstream after merge
- Disposition: upstream-pr

Lifecycle and placement: generic Codex model catalog addition in `packages/adapters/codex-local`, `packages/adapters/opencode-local`, `packages/paperclip-runner`, `server`, and `ui`, with no deployment-specific details and no schema change.

Adds `gpt-6.3-astra` matching Codex CLI `0.177.3` (`models_cache.json`):
- Listed first in `packages/adapters/codex-local/src/index.ts` `models`, `CODEX_LOCAL_FAST_MODE_SUPPORTED_MODELS`, and `packages/adapters/opencode-local/src/index.ts`.
- Minimum Codex CLI version `"0.177.3"`, with automatic same-class fallback (`gpt-6.2-astra` on `0.170.0`, `gpt-6-astra` on `0.160.0`, then `gpt-5.6-sol`) via `codexModelFallbackCandidates` / `compatibleCodexModel`.
- Supported reasoning efforts `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, and `persistent`, wired through `codex-local`, `ui/src/lib/codex-reasoning-effort.ts`, `server/src/services/native-runtime/provider-profile.ts`, `server/src/services/public-mcp/expanded-capabilities.ts`, `packages/paperclip-runner/src/contracts/native-execution.ts`, and `packages/paperclip-runner/runner/crates/runner-core/src/codex_provider.rs`.
- Unit tests added across `packages/adapters/codex-local`, `server`, and `ui`.

# Offer the `persistent` reasoning effort for Codex `gpt-6.3-astra` (APP-6359)

- Branch: `feat/astra-oom-runner`; checkpoint `1aadbd1962a8` reduction in [#506](https://github.com/applyinnovations/paperclip/pull/506)
- Upstream status: The model catalog part was superseded upstream by [paperclipai/paperclip#25024](https://github.com/paperclipai/paperclip/pull/25024) (`dcfcf1b62`), which checkpoint `1aadbd1962a8` contains. The `persistent` effort has not been offered yet.
- Disposition: upstream-pr — generic Codex reasoning-effort addition; offer it upstream, then drop it at the checkpoint that contains it
- Review-by: 2027-01-13

Checkpoint `1aadbd1962a8` took upstream's `gpt-6.3-astra` catalog entries, Codex
`0.177.3` model floor and fast-mode listing (`codex-local`, `opencode-local`),
and dropped the fork's copies. The same-class fallback chain this record used
to describe (`codexModelFallbackCandidates` / `compatibleCodexModel`) is no
longer in either tree.

Still carried: Codex CLI `0.177.3`'s bundled catalog lists `persistent` as a
reasoning effort for `gpt-6.3-astra`, and upstream's catalog stops at `ultra`.
The fork lists `persistent` for that model only:
`packages/adapters/codex-local/src/index.ts`
(`CODEX_LOCAL_PERSISTENT_REASONING_EFFORTS`), `ui/src/lib/codex-reasoning-effort.ts`,
`server/src/services/native-runtime/provider-profile.ts`,
`server/src/services/public-mcp/expanded-capabilities.ts`,
`packages/paperclip-runner/src/contracts/native-execution.ts` and
`packages/paperclip-runner/runner/crates/runner-core/src/codex_provider.rs`,
with unit tests in `codex-local`.

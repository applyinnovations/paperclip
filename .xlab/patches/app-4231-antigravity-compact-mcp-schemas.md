# Compact MCP tools/list schemas for Antigravity eager declaration budget

- Branch: `board/APP-4231-antigravity-compact-mcp-schemas`
- Upstream status: Not yet offered; generic Antigravity CLI compatibility fix (upstream candidate)
- Disposition: keep-minimal

The Antigravity CLI (`agy 1.5.19`) packs MCP tools smallest-first into a fixed eager declaration budget (~56 KB across an MCP server). Paperclip's 63-tool catalog serialized to ~82.5 KB in `tools/list`, causing `agy` to drop the 5 largest tools—`request_human_input` (8.0 KB), `paperclip_finish` (6.3 KB), `paperclip_block` (5.6 KB), `create_task` (3.8 KB), and `call_api` (2.7 KB)—from the model's tool declarations. Because `paperclip_finish` and `paperclip_block` were undeclared, every Antigravity run failed finalization with `native_finalization_missing`.

## Where it lives

- `packages/paperclip-runner/src/drivers/antigravity-tool-schema.ts`: `compactAntigravityToolDefinition` / `compactAntigravityInputSchema` projects `tools/list` entries into compact schemas (stripping validation-only keywords already enforced by AJV on `tools/call`, collapsing `const`/`["T","null"]`/`anyOf`/`oneOf`, trimming schema `description` metadata without touching properties named `description`, capping top-level descriptions, and narrowing `paperclip_finish`/`paperclip_block` legacy enum aliases to canonical values).
- `packages/paperclip-runner/src/drivers/runner-tool-bridge.ts`: adds optional `compactToolListSchemas?: boolean` applied only to `servedTools` in `tools/list`; `validators` on `tools/call` remain 100% unmodified.
- `packages/paperclip-runner/src/drivers/acpx/runtime-host.ts`: passes `compactToolListSchemas: true` alongside `schemaPatternDialect: "re2"` when `options.agent === "antigravity"`.
- `packages/paperclip-runner/src/drivers/antigravity-tool-schema.test.ts`: verifies the full generated catalog + `paperclip_finish` + `paperclip_block` stay well below `agy`'s eager budget and per-tool thresholds, preserves properties named `description`, and verifies `tools/call` still enforces the full original AJV validator.

## Why keep-minimal

`startRunnerToolBridge` and `AcpxRuntimeHost` are compiled directly into `packages/paperclip-runner`'s sidecar bundle; there is no plugin seam around `tools/list` schema projection for the Antigravity ACPX driver. Keep this minimal, Antigravity-scoped projection in place until upstream ships equivalent MCP schema compaction for `agy`.

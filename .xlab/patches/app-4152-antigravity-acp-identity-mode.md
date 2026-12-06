# Align Antigravity ACP runtime identity().mode with AcpxRuntimeHost provider mode

- Branch: `board/APP-4152-antigravity-acp-identity-mode`
- Upstream status: Not yet offered; generic Antigravity ACP runtime bug fix (upstream candidate)
- Disposition: keep-minimal

Ordinary (non-swarm) Antigravity runs resolve `binding.mode = resolveAcpxProviderMode("antigravity", undefined) === undefined` (`packages/paperclip-runner/src/drivers/acpx/provider-mode.ts`). However, `openAntigravityAcpRuntime` (`packages/paperclip-runner/src/drivers/acpx/antigravity-acp-runtime.ts:562`) hardcoded `mode: "persistent"` (an ACPX session-mode string, not a provider mode) in `identity()`.

When `AcpxRuntimeHost` admits any ordinary Antigravity session (`packages/paperclip-runner/src/drivers/acpx/runtime-host.ts:834-847`), it asserts `runtimeIdentity.mode === binding.mode`. Because `"persistent" !== undefined`, every ordinary Antigravity session (both admission-only verification and live agent runs) failed with `ACPX_ADMISSION_IDENTITY` (`classification=admission_identity`, `retryable=false`).

## Where it lives

- `packages/paperclip-runner/src/drivers/acpx/antigravity-acp-runtime.ts` (`openAntigravityAcpRuntime` → `identity()`): returns `...(options.mode ? { mode: options.mode } : {})` instead of hardcoded `mode: "persistent"`, matching `AcpxRuntimePortIdentity` and `acpx-runtime-adapter.ts`.
- `packages/paperclip-runner/src/drivers/acpx/antigravity-acp-runtime.test.ts`: asserts `identity.mode` is `undefined` for ordinary turns and verifies `createAcpxIdentityRecord` succeeds against `createAcpxRecoveryBinding` with `resolveAcpxProviderMode("antigravity", undefined)`.

## Why keep-minimal

`openAntigravityAcpRuntime` is compiled directly into `packages/paperclip-runner`'s sidecar bundle and invoked by `openQualifiedAcpxRuntime`; there is no plugin seam around its `identity()` return value. Keep this minimal one-line fix in place until upstream fixes `antigravity-acp-runtime.ts`.

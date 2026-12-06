# Omit provider mode from ordinary Antigravity ACP runtime identity

- Branch: `APP-4152-fix-antigravity-acp-runtime-identity-mode-mismatch-admission_identity` ([#319](https://github.com/applyinnovations/paperclip/pull/319))
- Upstream status: Not yet offered; generic ACPX/Antigravity admission bug fix (upstream candidate)
- Disposition: keep-minimal

`openAntigravityAcpRuntime().identity()` hardcoded `mode: "persistent"`. `identity.mode` is the ACPX provider mode, not session persistence, and ordinary (non-swarm) Antigravity bindings resolve no provider mode (`resolveAcpxProviderMode("antigravity", undefined) === undefined`). `AcpxRuntimeHost` compares `runtimeIdentity.mode` with `binding.mode` at admission, so every ordinary Antigravity session (admission-only verification and live runs) failed with `ACPX_ADMISSION_IDENTITY` (`classification=admission_identity`, `retryable=false`).

## Where it lives

- `packages/paperclip-runner/src/drivers/acpx/antigravity-acp-runtime.ts` (`openAntigravityAcpRuntime().identity()`): returns `mode` only when `options.mode` is bound, the same way the generic ACPX adapter does.
- `packages/paperclip-runner/src/drivers/acpx/antigravity-acp-runtime.test.ts`: the real runtime identity has no `mode` and passes `createAcpxIdentityRecord` against an ordinary Antigravity binding (fails on the old code).
- `packages/paperclip-runner/src/drivers/acpx/runtime-host.test.ts`: `AcpxRuntimeHost` admits ordinary Antigravity and still rejects a stray `mode: "persistent"`.

## Why keep-minimal

A one-expression change in upstream's runtime; drop it once upstream ships the same fix.

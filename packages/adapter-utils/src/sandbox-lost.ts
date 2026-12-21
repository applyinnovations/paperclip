/**
 * A sandbox provider reports a sandbox it has lost (its pod deleted, expired
 * or replaced) by putting this marker in the failed command's stderr. The
 * Kubernetes provider defines the same token in its `pod-identity.ts`
 * (`SANDBOX_LOST_MARKER`); the two must stay identical.
 *
 * A lost sandbox is final: no later command on the lease can succeed. The
 * host stops retrying and stops polling it instead of reporting the failure
 * as a timeout (APP-1691).
 */
export const SANDBOX_LOST_MARKER = "[paperclip:sandbox_lost]";

/** `code` on an error thrown for a command whose sandbox is lost. */
export const SANDBOX_LOST_ERROR_CODE = "PAPERCLIP_SANDBOX_LOST";

/** True when a command's output carries the provider's lost-sandbox marker. */
export function isSandboxLostOutput(value: unknown): boolean {
  return typeof value === "string" && value.includes(SANDBOX_LOST_MARKER);
}

/**
 * True when `error` (or an error it wraps as `cause`) reports a lost sandbox.
 *
 * The host tags its own command failures with {@link SANDBOX_LOST_ERROR_CODE}.
 * A provider's native file sync throws instead, and that error reaches the host
 * through the plugin RPC, which keeps the message but replaces `code` with the
 * JSON-RPC error code. So the marker in the message counts as well.
 */
export function isSandboxLostError(error: unknown): boolean {
  for (let current = error, depth = 0; current && typeof current === "object" && depth < 5; depth += 1) {
    if ((current as { code?: unknown }).code === SANDBOX_LOST_ERROR_CODE) return true;
    if (isSandboxLostOutput((current as { message?: unknown }).message)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

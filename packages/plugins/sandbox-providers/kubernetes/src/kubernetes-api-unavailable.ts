import type { PluginEnvironmentExecuteResult } from "@paperclipai/plugin-sdk";
import { describeExecError } from "./pod-exec.js";

/**
 * Result `errorCode` for an exec, readiness or pod lookup that could not reach
 * the Kubernetes API server at the connection level. The host treats it as
 * temporary infrastructure loss and retries the run from its saved session.
 */
export const KUBERNETES_API_UNAVAILABLE_ERROR_CODE = "kubernetes_api_unavailable";

// Connection-level errnos only. A command that ran and exited non-zero, an exec
// watchdog timeout, or an apiserver refusal (V1Status) never matches.
const KUBERNETES_API_CONNECTION_ERRNOS = ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "EAI_AGAIN"] as const;
const KUBERNETES_API_CONNECTION_ERRNO_PATTERN = new RegExp(`\\b(${KUBERNETES_API_CONNECTION_ERRNOS.join("|")})\\b`);

/**
 * The connection errno when a Kubernetes client call (exec WebSocket upgrade,
 * readiness poll, pod lookup) failed because the API server was unreachable,
 * else null. Call this only on a rejection from the Kubernetes client itself:
 * the message fallback is safe there because the client error never carries
 * output of the command run in the pod.
 */
export function kubernetesApiConnectionErrno(err: unknown): string | null {
  const isErrno = (value: unknown): value is string =>
    typeof value === "string" && (KUBERNETES_API_CONNECTION_ERRNOS as readonly string[]).includes(value);
  // The errno sits on the error itself, on its `cause` (fetch wrappers), or on
  // the `error` of a `ws` ErrorEvent (a failed exec WebSocket upgrade).
  const pending: unknown[] = [err];
  for (let depth = 0; pending.length > 0 && depth < 8; depth++) {
    const current = pending.shift();
    if (!current || typeof current !== "object") continue;
    const record = current as Record<string, unknown>;
    if (isErrno(record.code)) return record.code;
    if (isErrno(record.errno)) return record.errno;
    pending.push(record.cause, record.error);
  }
  return KUBERNETES_API_CONNECTION_ERRNO_PATTERN.exec(describeExecError(err))?.[1] ?? null;
}

/**
 * The execute result for a Kubernetes client call that could not reach the API
 * server (see `kubernetesApiConnectionErrno`). It is a timed-out, exit-less
 * result like any other exec transport failure, plus a typed `errorCode` so the
 * host records the cause and retries the run instead of failing it as an
 * adapter error. Returns null for any other failure.
 */
export function kubernetesApiUnavailableResult(
  err: unknown,
  stderr: string,
  metadata: Record<string, unknown>,
): PluginEnvironmentExecuteResult | null {
  const errno = kubernetesApiConnectionErrno(err);
  if (!errno) return null;
  return {
    exitCode: null,
    timedOut: true,
    stdout: "",
    stderr,
    errorCode: KUBERNETES_API_UNAVAILABLE_ERROR_CODE,
    metadata: { ...metadata, kubernetesApiUnavailable: { errno } },
  };
}

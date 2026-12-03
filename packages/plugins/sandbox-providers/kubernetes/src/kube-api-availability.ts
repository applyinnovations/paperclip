import type { PluginLogger } from "@paperclipai/plugin-sdk";

/**
 * Whether a Kubernetes client error means the API server could not be reached
 * or refused the request for a moment, rather than that the request was wrong.
 *
 * A single control-plane cluster loses its API server for a minute or two on
 * every Kubernetes upgrade or API server config apply. In-cluster clients then
 * get `connect ECONNREFUSED` on the `kubernetes` Service, because the stopping
 * API server removes itself from the Service endpoints.
 *
 * Only structured fields are read: the errno `code` that Node's network stack
 * sets, or the HTTP status a `@kubernetes/client-node` ApiException carries in
 * `code`/`statusCode`. Message text is never parsed. The errno set matches the
 * host's transient set (server/src/services/environment-provider-unavailable-error.ts),
 * so an error that survives to the host is classified the same way there.
 */
const UNAVAILABLE_ERRNOS: ReadonlySet<string> = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET",
]);
const UNAVAILABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);

function field(value: unknown, key: string): unknown {
  try {
    return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
  } catch {
    return undefined;
  }
}

/** The errno or HTTP status that marks `error` as API-unavailable, or null. */
export function kubeApiUnavailableReason(error: unknown): string | null {
  for (let cause = error, depth = 0; cause && depth < 4; cause = field(cause, "cause"), depth++) {
    const code = field(cause, "code");
    if (typeof code === "string" && UNAVAILABLE_ERRNOS.has(code)) return code;
    const status = [code, field(cause, "statusCode")].find((value) => typeof value === "number");
    if (typeof status === "number") return UNAVAILABLE_HTTP_STATUSES.has(status) ? `HTTP ${status}` : null;
  }
  return null;
}

export function isKubeApiUnavailableError(error: unknown): boolean {
  return kubeApiUnavailableReason(error) !== null;
}

/**
 * A change in whether the Kubernetes API server could be reached while waiting
 * for a Sandbox. Reported once when the API becomes unreachable and once when
 * it is reachable again, never for every poll.
 */
export type KubeApiAvailabilityEvent =
  | { available: false; reason: string }
  | { available: true; unavailableForMs: number };

// One line when the Kubernetes API stops answering a Sandbox readiness wait and
// one when it answers again, so a control-plane restart shows in the logs with
// its duration without a line for every poll.
export function logKubeApiAvailability(
  logger: Pick<PluginLogger, "info" | "warn"> | undefined,
  runId: string | undefined,
  namespace: string,
  sandbox: string,
  event: KubeApiAvailabilityEvent,
): void {
  if (!logger) return;
  const meta = { event: "kubernetes_api_availability", runId: runId ?? null, namespace, sandbox };
  if (event.available) {
    logger.info("Kubernetes API reachable again; still waiting for the Sandbox to be Ready",
      { ...meta, available: true, unavailableForMs: event.unavailableForMs });
  } else {
    logger.warn("Kubernetes API unreachable while waiting for the Sandbox to be Ready; waiting on the start-up budget",
      { ...meta, available: false, reason: event.reason });
  }
}

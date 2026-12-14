/**
 * Run failure code for a sandbox exec (or its WebSocket upgrade, readiness poll
 * or pod lookup) that could not reach the Kubernetes API server at the
 * connection level: ECONNREFUSED, ECONNRESET, ETIMEDOUT, EHOSTUNREACH or
 * EAI_AGAIN. Pod exec goes through the API server, so every exec fails while it
 * restarts (for example during a cluster upgrade).
 *
 * This is temporary infrastructure loss, not a defect in the agent or its
 * command. The run is retried with the bounded transient schedule and resumes
 * its saved session on the same workspace, like a lost process. A command that
 * ran and exited non-zero never carries this code; it stays `adapter_failed`.
 */
export const KUBERNETES_API_UNAVAILABLE_CODE = "kubernetes_api_unavailable";

/** A sandbox provider could not reach the Kubernetes API server. */
export class KubernetesApiUnavailableError extends Error {
  readonly code = KUBERNETES_API_UNAVAILABLE_CODE;
  /** The connection errno the provider observed, when it reported one. */
  readonly errno: string | null;

  constructor(input: { message: string; errno?: string | null; cause?: unknown }) {
    super(input.message, input.cause === undefined ? undefined : { cause: input.cause });
    this.name = "KubernetesApiUnavailableError";
    this.errno = input.errno ?? null;
  }
}

/**
 * Find the typed failure through adapter and orchestrator error wrappers. Only
 * the structured error counts: matching an errno in message text could promote
 * a command's own output (which may mention ECONNREFUSED) into a retry.
 */
export function findKubernetesApiUnavailableError(error: unknown): KubernetesApiUnavailableError | null {
  for (let cause = error, depth = 0; cause && depth < 6; cause = (cause as { cause?: unknown }).cause, depth++) {
    if (cause instanceof KubernetesApiUnavailableError) return cause;
  }
  return null;
}

/** Turn a provider execute result that carries the typed code into the error. */
export function kubernetesApiUnavailableErrorFromResult(result: {
  errorCode?: string | null;
  stderr?: string | null;
  metadata?: Record<string, unknown> | null;
}): KubernetesApiUnavailableError | null {
  if (result.errorCode !== KUBERNETES_API_UNAVAILABLE_CODE) return null;
  const evidence = result.metadata?.kubernetesApiUnavailable as { errno?: unknown } | undefined;
  const errno = typeof evidence?.errno === "string" ? evidence.errno : null;
  const detail = (result.stderr ?? "").trim().slice(0, 500);
  return new KubernetesApiUnavailableError({
    errno,
    message: `Kubernetes API server unavailable during sandbox exec${detail ? `: ${detail}` : ""}`,
  });
}

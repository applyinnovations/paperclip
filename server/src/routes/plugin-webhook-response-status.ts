/**
 * HTTP status for a webhook delivery the worker handled: the status from the
 * plugin's `onWebhook` result when it is an integer 2xx, 4xx or 5xx,
 * otherwise 200. Plugins whose `onWebhook` returns nothing keep getting 200.
 */
export function pluginWebhookResponseStatus(result: unknown): number {
  const status = typeof result === "object" && result !== null
    ? (result as { status?: unknown }).status
    : undefined;
  if (typeof status !== "number" || !Number.isInteger(status)) return 200;
  if ((status >= 200 && status < 300) || (status >= 400 && status < 600)) return status;
  return 200;
}

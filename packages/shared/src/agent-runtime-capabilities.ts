import { z } from "zod";

/**
 * Optional runtime capabilities an agent opts into, stored at
 * `agent.runtimeConfig.runtimeCapabilities`. Every capability defaults to off.
 *
 * - `browser`: the agent's sandbox gets a browser sidecar container that the
 *   agent drives over loopback (APP-1574, RFC §4.1). Only the Kubernetes
 *   sandbox provider supports it today; other providers ignore the flag.
 */
export const agentRuntimeCapabilitiesSchema = z.object({
  browser: z.boolean().optional(),
}).strict();

export type AgentRuntimeCapabilities = z.infer<typeof agentRuntimeCapabilitiesSchema>;

/** The capabilities an agent turned on, as the server hands them to a sandbox provider. */
export type RequestedRuntimeCapabilities = { browser: true };

/** The capabilities the agent turned on; `null` when none is on. */
export function readAgentRuntimeCapabilities(runtimeConfig: unknown): RequestedRuntimeCapabilities | null {
  if (!runtimeConfig || typeof runtimeConfig !== "object" || Array.isArray(runtimeConfig)) return null;
  const raw = (runtimeConfig as Record<string, unknown>).runtimeCapabilities;
  const parsed = agentRuntimeCapabilitiesSchema.safeParse(raw);
  if (!parsed.success) return null;
  return parsed.data.browser === true ? { browser: true } : null;
}

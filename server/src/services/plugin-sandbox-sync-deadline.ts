import type { Db } from "@paperclipai/db";
import { resolvePluginSandboxProviderDriverById } from "./plugin-environment-driver.js";

/**
 * Floor for a plugin sandbox sync RPC when the provider config sets no
 * `timeoutMs`. Callers pass `minimumTimeoutMs` only for transfers that need
 * more than this (see remote-workspace-transport).
 */
export const PLUGIN_SANDBOX_SYNC_DEFAULT_TIMEOUT_MS = 5 * 60_000;

/**
 * The default deadline for a plugin sandbox sync RPC (`environmentSyncIn` /
 * `environmentSyncOut`) when the provider config sets no `timeoutMs`.
 *
 * A sync may first wait for the provider to bring the sandbox back (a parked
 * session resumes within the driver's acquire budget) and then move the
 * workspace, so it gets the same budget as an acquire: the driver's
 * `defaultAcquireTimeoutMs`, with a floor of 5 minutes. Without this the RPC
 * falls back to the worker manager's generic 30 s default, and the host gives
 * up while the worker is still syncing.
 */
export function pluginSandboxSyncDefaultTimeoutMs(defaultAcquireTimeoutMs: number | undefined): number {
  return Math.max(
    PLUGIN_SANDBOX_SYNC_DEFAULT_TIMEOUT_MS,
    typeof defaultAcquireTimeoutMs === "number" && Number.isFinite(defaultAcquireTimeoutMs)
      ? defaultAcquireTimeoutMs
      : 0,
  );
}

/**
 * Reads the pinned plugin's driver declaration and returns its sync default.
 * A failed or empty lookup yields the floor rather than failing the sync.
 */
export async function resolvePluginSandboxSyncDefaultTimeoutMs(input: {
  db: Db;
  pluginId: string;
  driverKey: string;
}): Promise<number> {
  const declaration = await resolvePluginSandboxProviderDriverById(input).catch(() => null);
  return pluginSandboxSyncDefaultTimeoutMs(declaration?.driver.defaultAcquireTimeoutMs);
}

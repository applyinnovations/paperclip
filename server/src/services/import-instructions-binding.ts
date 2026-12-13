/**
 * A replace import updates an existing agent with the package's
 * `adapterConfig`, which carries no instruction bundle keys, and writes them
 * back only when the bundle materializes. When materialization is refused
 * (for example, a changed entry file must go through the canonical revision
 * API), the agent would be left with no `instructionsFilePath` and run with
 * no role instructions. This puts the agent's previous binding back.
 */

export const INSTRUCTIONS_BUNDLE_CONFIG_KEYS = [
  "instructionsBundleMode",
  "instructionsRootPath",
  "instructionsEntryFile",
  "instructionsFilePath",
  "agentsMdPath",
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The previous instruction bundle keys missing from `current`, or null when
 * there is nothing to restore: no previous binding, or `current` already has
 * a binding of its own (set by the import or by a materialization).
 */
export function missingInstructionsBundleBinding(
  current: unknown,
  previous: unknown,
): Record<string, unknown> | null {
  if (!isPlainRecord(previous)) return null;
  const currentConfig = isPlainRecord(current) ? current : {};
  if (INSTRUCTIONS_BUNDLE_CONFIG_KEYS.some((key) => currentConfig[key] !== undefined)) return null;
  const restored: Record<string, unknown> = {};
  for (const key of INSTRUCTIONS_BUNDLE_CONFIG_KEYS) {
    if (previous[key] !== undefined) restored[key] = previous[key];
  }
  return Object.keys(restored).length > 0 ? restored : null;
}

interface AgentWithAdapterConfig {
  id: string;
  adapterConfig?: unknown;
}

/**
 * Restore `previousAdapterConfig`'s instruction bundle binding on `agent` after
 * an import failed to materialize its bundle. Returns the updated agent, or
 * `agent` unchanged when there is nothing to restore or the update finds no
 * agent.
 */
export async function restoreInstructionsBundleBinding<T extends AgentWithAdapterConfig>(
  agents: { update(id: string, patch: { adapterConfig: Record<string, unknown> }): Promise<T | null> },
  agent: T,
  previousAdapterConfig: unknown,
): Promise<T> {
  const restored = missingInstructionsBundleBinding(agent.adapterConfig, previousAdapterConfig);
  if (!restored) return agent;
  const current = isPlainRecord(agent.adapterConfig) ? agent.adapterConfig : {};
  return await agents.update(agent.id, { adapterConfig: { ...current, ...restored } }) ?? agent;
}

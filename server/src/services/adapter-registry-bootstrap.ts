import type { AdapterRegistryEntryParsed } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { listServerAdapters } from "../adapters/registry.js";
export { parseAdapterRegistryEnv, type AdapterRegistryEnv } from "./adapter-registry-config.js";

const PAPERCLIP_RUNNER_HARNESS_ADAPTER_RE = /^paperclip_runner_[a-z0-9_-]+$/;

function isDeclaredAdapterInstalled(type: string, knownTypes: ReadonlySet<string>): boolean {
  if (knownTypes.has(type)) return true;
  return PAPERCLIP_RUNNER_HARNESS_ADAPTER_RE.test(type) && knownTypes.has("paperclip_runner");
}

export function reconcileAdapterAvailability(
  registry: AdapterRegistryEntryParsed[] | null,
): { enabled: string[]; disabled: string[] } {
  if (!registry) return { enabled: [], disabled: [] };

  const knownTypes = new Set(listServerAdapters().map((a) => a.type));
  const declared = new Map(registry.map((e) => [e.adapterType, e]));

  const missing = [...declared.keys()].filter((t) => !isDeclaredAdapterInstalled(t, knownTypes));
  if (missing.length > 0) {
    throw new Error(
      `PAPERCLIP_ADAPTERS declares adapter type(s) with no installed adapter: ${missing.join(", ")}`,
    );
  }

  const enabled: string[] = [];
  const disabled: string[] = [];
  for (const type of knownTypes) {
    const entry = declared.get(type);
    const shouldEnable = entry !== undefined
      ? entry.enabled !== false
      : type === "paperclip_runner" &&
        [...declared.entries()].some(
          ([key, value]) => PAPERCLIP_RUNNER_HARNESS_ADAPTER_RE.test(key) && value.enabled !== false,
        );
    (shouldEnable ? enabled : disabled).push(type);
  }

  logger.info({ enabled, disabled }, "validated adapter availability from PAPERCLIP_ADAPTERS");
  return { enabled, disabled };
}

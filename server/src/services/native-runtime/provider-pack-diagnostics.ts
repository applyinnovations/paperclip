/**
 * Explicit, non-blocking provider pack health diagnostics (APP-6667).
 *
 * A run verifies only its own provider's part of the shared provider pack,
 * so a broken binary of a provider nobody is using no longer fails runs (the
 * OpenCode postinstall placeholder took down Claude runs before this). Such
 * a binary would then go unnoticed until someone selects that provider. An
 * explicit environment probe (Test) therefore checks every provider the
 * pack declares, one verification each, without stopping at the first
 * broken one, and reports what it found:
 *
 * - a structured `provider_pack.diagnostic_unhealthy` warning (or
 *   `provider_pack.diagnostic_healthy`) per provider;
 * - `paperclip_provider_pack_diagnostic_unhealthy{provider, check}` (see
 *   provider-pack-probe-metrics.ts);
 * - a redacted summary the probe returns as `details.providerPackHealth`.
 *
 * Diagnostics never throw and never change a probe's result. They run only
 * when an operator asks for a probe: nothing here polls or runs in the
 * background.
 */
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { logger } from "../../middleware/logger.js";
import { redactSensitiveText } from "../../redaction.js";
import { providerPackScopeKey, type PackProvider, type ProviderPackIdentity } from "./provider-pack-compatibility.js";
import { providerPackProbeFailure, recordProviderPackDiagnosticHealth } from "./provider-pack-probe-metrics.js";
import { verifyRemoteProviderPack } from "./remote-provider-pack-verification.js";

export type ProviderPackDiagnosticReport = {
  /** True when every checked provider is healthy. */
  ok: boolean;
  packDigest: string;
  checkedProviders: string[];
  unhealthyProviders: Array<{ provider: string; check: string; outcome: "incompatible" | "unavailable" }>;
};

const SAFE_AGENT = /^[a-z0-9-]{1,40}$/;
const MAX_DIAGNOSED_PROVIDERS = 16;
const DIAGNOSTIC_CONCURRENCY = 3;

/** Every provider `manifest` declares: OpenCode, the builtin ACPX agents and each declared asset or profile. */
export function providerPackDiagnosticProviders(manifest: Pick<ProviderPackIdentity, "payload">): PackProvider[] {
  const agents = new Set<string>(["claude", "codex"]);
  if (manifest.payload.artifacts.grokLauncher) agents.add("grok");
  for (const source of [manifest.payload.providers, manifest.payload.candidateProviders, manifest.payload.acpxProfileDigests]) {
    for (const agent of Object.keys(source ?? {})) if (SAFE_AGENT.test(agent)) agents.add(agent);
  }
  return [{ kind: "opencode" as const },
    ...[...agents].sort().map(agent => ({ kind: "acpx" as const, agent }))].slice(0, MAX_DIAGNOSED_PROVIDERS);
}

/**
 * Checks each provider the pack at `packRoot` declares, independently, and
 * reports the unhealthy ones. Never throws.
 */
export async function diagnoseRemoteProviderPack(input: {
  runner: CommandManagedRuntimeRunner;
  cwd: string;
  packRoot: string;
  manifest: ProviderPackIdentity;
  environmentId?: string;
  /** Accept a pack whose manifest differs from `manifest` only in build provenance. */
  acceptProvenance?: boolean;
}): Promise<ProviderPackDiagnosticReport> {
  const packDigest = input.manifest.digest;
  const report: ProviderPackDiagnosticReport = { ok: true, packDigest, checkedProviders: [], unhealthyProviders: [] };
  try {
    const providers = providerPackDiagnosticProviders(input.manifest);
    const results = new Array<{ provider: string; failure: ReturnType<typeof providerPackProbeFailure> | null; detail?: string }>(providers.length);
    let next = 0;
    const worker = async () => {
      while (next < providers.length) {
        const index = next++;
        const provider = providers[index]!;
        const scopeKey = providerPackScopeKey(provider);
        try {
          await verifyRemoteProviderPack({ runner: input.runner, cwd: input.cwd, packRoot: input.packRoot,
            manifest: input.manifest, provider, acceptProvenance: input.acceptProvenance === true, probeScope: "diagnostic" });
          results[index] = { provider: scopeKey, failure: null };
        } catch (error) {
          results[index] = { provider: scopeKey, failure: providerPackProbeFailure(error),
            detail: redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 400) };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DIAGNOSTIC_CONCURRENCY, providers.length) }, worker));
    for (const result of results) {
      report.checkedProviders.push(result.provider);
      recordProviderPackDiagnosticHealth(result.provider, result.failure?.check ?? null);
      if (result.failure) {
        report.ok = false;
        report.unhealthyProviders.push({ provider: result.provider, ...result.failure });
        logger.warn({ event: "provider_pack.diagnostic_unhealthy", provider: result.provider, check: result.failure.check,
          outcome: result.failure.outcome, packDigest, environmentId: input.environmentId, detail: result.detail },
        "provider pack diagnostic found an unhealthy provider; runs of other providers are not blocked");
      } else {
        logger.info({ event: "provider_pack.diagnostic_healthy", provider: result.provider, packDigest, environmentId: input.environmentId },
          "provider pack diagnostic found the provider healthy");
      }
    }
  } catch (error) {
    // Diagnostics never fail a probe.
    report.ok = false;
    logger.warn({ event: "provider_pack.diagnostic_failed", packDigest, environmentId: input.environmentId,
      detail: redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 400) },
    "provider pack diagnostic could not complete");
  }
  return report;
}

/** Sentinel the discovery command prints before each preinstalled pack root. */
export const PROVIDER_PACK_ROOT_SENTINEL = "PAPERCLIP_PACK_ROOT=";
export const DISCOVER_PREINSTALLED_PROVIDER_PACK_COMMAND =
  `for candidate in /opt/paperclip-runner/provider-pack "$HOME/.local/share/paperclip-runner/provider-pack"; do if [ -f "$candidate/provider-pack.json" ]; then printf '${PROVIDER_PACK_ROOT_SENTINEL}%s\\n' "$candidate"; fi; done`;

/** The first preinstalled pack root a discovery command reported, or null. */
export function parsePreinstalledProviderPackRoot(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith(PROVIDER_PACK_ROOT_SENTINEL)) continue;
    const root = line.slice(PROVIDER_PACK_ROOT_SENTINEL.length).trim();
    if (root.startsWith("/") && !root.split("/").includes("..") && root.length <= 512) return root;
  }
  return null;
}

/**
 * Diagnoses the sandbox image's preinstalled provider pack against the
 * controller's provider pack manifest. Returns null, without running anything
 * on the sandbox, when the controller has no provider pack configured, and
 * without diagnosing when the sandbox has no preinstalled pack or another
 * platform. Never throws.
 */
export async function probeSandboxProviderPackHealth(input: {
  runner: CommandManagedRuntimeRunner;
  environmentId?: string;
  platform?: { platform?: unknown; architecture?: unknown } | null;
  /** Test seam: the controller's provider pack manifest. */
  loadManifest?: () => Promise<ProviderPackIdentity | null>;
}): Promise<ProviderPackDiagnosticReport | null> {
  try {
    const manifest = await (input.loadManifest ?? loadControllerProviderPackManifest)();
    if (!manifest) return null;
    const platform = input.platform;
    if (platform && (platform.platform !== manifest.payload.target.platform
      || platform.architecture !== manifest.payload.target.architecture)) return null;
    const discovered = await input.runner.execute({ command: "sh", args: ["-c", DISCOVER_PREINSTALLED_PROVIDER_PACK_COMMAND],
      bypassSession: true, timeoutMs: 10_000 });
    if (discovered.exitCode !== 0 || discovered.timedOut) return null;
    const packRoot = parsePreinstalledProviderPackRoot(discovered.stdout);
    if (!packRoot) return null;
    return await diagnoseRemoteProviderPack({ runner: input.runner, cwd: packRoot, packRoot, manifest,
      environmentId: input.environmentId, acceptProvenance: true });
  } catch {
    return null;
  }
}

async function loadControllerProviderPackManifest(): Promise<ProviderPackIdentity | null> {
  const configured = process.env.PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH?.trim();
  if (!configured) return null;
  const { resolveRemoteProviderPackSource } = await import("./native-session-executor.js");
  return resolveRemoteProviderPackSource(configured).manifest;
}

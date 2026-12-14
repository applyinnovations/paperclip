/**
 * Process-level provider pack probe outcomes for the opt-in `/metrics`
 * listener (process-metrics.ts), APP-6667.
 *
 * - `paperclip_provider_pack_probe_total{scope, provider, outcome, check}`
 *   counts every remote provider pack verification: `scope` is `runtime` (a
 *   run's own provider), `full` (the whole pack, as build and install
 *   verification check it) or `diagnostic` (an explicit environment probe);
 *   `outcome` is `ok`, `incompatible` or `unavailable`.
 * - `paperclip_provider_pack_diagnostic_unhealthy{provider, check}` is 1 for
 *   a provider an explicit diagnostic last found unhealthy and 0 once a later
 *   diagnostic finds it healthy again. Runs never set it: an unused
 *   provider's broken binary does not block another provider's run, so this
 *   gauge is where it shows up.
 *
 * Every label is from a closed set (see the sanitizers below). No label
 * carries company, agent, run, path or raw error data.
 */
import { Counter, Gauge, type Registry } from "@prometheus-io/client";
import { PROVIDER_PACK_ARTIFACT_NAMES, PROVIDER_PACK_PACKAGE_PINS } from "./provider-pack-compatibility.js";

export type ProviderPackProbeScope = "runtime" | "diagnostic" | "full";
export type ProviderPackProbeOutcome = "ok" | "incompatible" | "unavailable";

const KNOWN_PROVIDERS = new Set([
  "all", "opencode",
  ...["claude", "codex", "grok", "cursor", "copilot", "pi", "kimi", "antigravity"].map(agent => `acpx:${agent}`),
]);

/** A closed provider label from a scope key (`core:` prefixes are dropped). */
export function providerPackMetricProvider(scopeKey: string): string {
  const base = scopeKey.startsWith("core:") ? scopeKey.slice("core:".length) : scopeKey;
  if (KNOWN_PROVIDERS.has(base)) return base;
  return base.startsWith("acpx:") ? "acpx:other" : "other";
}

const KNOWN_CHECKS = new Set([
  "none",
  // Remote content verification.
  "manifest_unreadable", "manifest_invalid", "manifest_mismatch", "dist_digest", "candidate_digest", "node_version",
  "target", "installed_manifest_invalid", "pack_verifier_failed", "pack_verifier_unavailable",
  "opencode_verifier_failed", "opencode_verifier_unavailable", "opencode_version",
  ...PROVIDER_PACK_ARTIFACT_NAMES.map(name => `artifact_digest:${name}`),
  ...Object.keys(PROVIDER_PACK_PACKAGE_PINS).map(pkg => `package_version:${pkg}`),
  // Immutable installation compatibility.
  "installation_unprotected", "installation_root", "manifest_missing", "schema", "manifest_digest", "exact_identity",
  "expected_compatibility_missing", "compatibility_revision", "expected_contract_digest_missing",
  "contract_digest_missing", "contract_digest", "opencode_pin_missing", "artifact_identity", "opencode_proxy", "acpx_profile",
]);

/** A closed check label from a verification `failureCheck`. */
export function providerPackMetricCheck(failureCheck: string | undefined): string {
  if (!failureCheck) return "other";
  if (failureCheck.startsWith("manifest_mismatch")) return "manifest_mismatch";
  if (failureCheck.startsWith("artifact:")) return "artifact_identity";
  return KNOWN_CHECKS.has(failureCheck) ? failureCheck : "other";
}

/** The failed check and outcome a verification error reports. */
export function providerPackProbeFailure(error: unknown): { check: string; outcome: Exclude<ProviderPackProbeOutcome, "ok"> } {
  const failureCheck = (error as { failureCheck?: unknown } | null)?.failureCheck;
  const check = providerPackMetricCheck(typeof failureCheck === "string" ? failureCheck : undefined);
  const message = error instanceof Error ? error.message : "";
  const unavailable = check.endsWith("_unavailable") || message.startsWith("runner_remote_provider_verification_unavailable");
  return { check, outcome: unavailable ? "unavailable" : "incompatible" };
}

const probeCounts = new Map<string, { scope: ProviderPackProbeScope; provider: string; outcome: ProviderPackProbeOutcome; check: string; count: number }>();
/** provider -> check -> 0 | 1 */
const diagnosticHealth = new Map<string, Map<string, 0 | 1>>();

export function recordProviderPackProbe(input: { scope: ProviderPackProbeScope; scopeKey: string; outcome: ProviderPackProbeOutcome; check?: string }): void {
  const provider = providerPackMetricProvider(input.scopeKey);
  const check = input.outcome === "ok" ? "none" : providerPackMetricCheck(input.check);
  const key = `${input.scope}\u0000${provider}\u0000${input.outcome}\u0000${check}`;
  const entry = probeCounts.get(key);
  if (entry) entry.count += 1;
  else probeCounts.set(key, { scope: input.scope, provider, outcome: input.outcome, check, count: 1 });
}

/** Records one provider's explicit diagnostic result: unhealthy on `check`, or healthy when `check` is null. */
export function recordProviderPackDiagnosticHealth(scopeKey: string, check: string | null): void {
  const provider = providerPackMetricProvider(scopeKey);
  const checks = diagnosticHealth.get(provider) ?? new Map<string, 0 | 1>();
  for (const known of checks.keys()) checks.set(known, 0);
  if (check !== null) checks.set(providerPackMetricCheck(check), 1);
  if (checks.size > 0) diagnosticHealth.set(provider, checks);
}

export function providerPackProbeCounts() {
  return [...probeCounts.values()].map(entry => ({ ...entry }));
}

export function providerPackDiagnosticHealth() {
  return [...diagnosticHealth].flatMap(([provider, checks]) => [...checks].map(([check, value]) => ({ provider, check, value })));
}

export function registerProviderPackMetrics(registry: Registry): void {
  new Counter({
    name: "paperclip_provider_pack_probe_total",
    help: "Remote provider pack verifications, by scope (runtime, full, diagnostic), provider, outcome and failed check.",
    labelNames: ["scope", "provider", "outcome", "check"],
    registers: [registry],
    collect() {
      this.reset();
      for (const { scope, provider, outcome, check, count } of probeCounts.values()) {
        this.inc({ scope, provider, outcome, check }, count);
      }
    },
  });
  new Gauge({
    name: "paperclip_provider_pack_diagnostic_unhealthy",
    help: "1 when the last explicit provider pack diagnostic found the provider unhealthy on the check, 0 once it is healthy again.",
    labelNames: ["provider", "check"],
    registers: [registry],
    collect() {
      this.reset();
      for (const { provider, check, value } of providerPackDiagnosticHealth()) this.set({ provider, check }, value);
    },
  });
}

/** Tests only. */
export function resetProviderPackMetricsForTest(): void {
  probeCounts.clear();
  diagnosticHealth.clear();
}

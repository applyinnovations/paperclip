import type { Db, agents } from "@paperclipai/db";
import { PROVIDER_ARTIFACT_WAIT_RETRY_REASON } from "../modules/run-dispatch/domain/wake-context.js";

export { PROVIDER_ARTIFACT_WAIT_RETRY_REASON };
export const PROVIDER_ARTIFACT_INCOMPATIBLE_CODE = "runner_remote_provider_artifact_incompatible";
export const PROVIDER_ARTIFACT_WAIT_WAKE_REASON = "provider_artifact_retry";
export const PROVIDER_ARTIFACT_WAIT_KEY = "providerArtifactWait";
export const PROVIDER_ARTIFACT_WAIT = {
  alertWindowMs: 60 * 60_000,
  slowProbeIntervalMs: 10 * 60_000,
  maxDistinctFailedDigests: 2,
} as const;

export type ProviderArtifactIdentity = {
  environmentId: string | null;
  environmentName: string | null;
  providerPackDigest: string | null;
  runtimeImageDigest: string | null;
  sandboxAdapterType: string | null;
};
export type ProviderArtifactWait = ProviderArtifactIdentity & { waitingSince: string; failedDigests: string[] };
export type ProviderArtifactFailure = ProviderArtifactIdentity & { failureCheck: string | null; failedAt: string };

export function artifactDigest(identity: ProviderArtifactIdentity) {
  return JSON.stringify([identity.providerPackDigest, identity.runtimeImageDigest]);
}

export function artifactWaitDecision(identity: ProviderArtifactIdentity, previous: unknown, now: Date) {
  const saved = previous as Partial<ProviderArtifactWait> | null;
  const start = saved?.environmentId === identity.environmentId ? Date.parse(saved.waitingSince ?? "") : NaN;
  const since = Number.isFinite(start) && start <= now.getTime() ? start : now.getTime();
  const prior = Number.isFinite(start) && Array.isArray(saved?.failedDigests)
    ? saved.failedDigests.filter(d => typeof d === "string").slice(0, PROVIDER_ARTIFACT_WAIT.maxDistinctFailedDigests) : [];
  const failedDigests = [...new Set([...prior, artifactDigest(identity)])];
  const remaining = since + PROVIDER_ARTIFACT_WAIT.alertWindowMs - now.getTime();
  const wait = { ...identity, waitingSince: new Date(since).toISOString(), failedDigests };
  const reason = failedDigests.length >= PROVIDER_ARTIFACT_WAIT.maxDistinctFailedDigests ? "distinct_digests"
    : remaining <= 0 ? "alert_window" : null;
  return { wait, reason, delayMs: Math.min(PROVIDER_ARTIFACT_WAIT.slowProbeIntervalMs, Math.max(0, remaining)) };
}

export async function activeProviderPackDigest(path = process.env.PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH) {
  try {
    const source = await import("./native-runtime/native-session-executor.js");
    return (path?.trim() ? source.resolveRemoteProviderPackSource(path).manifest
      : source.readBundledRemoteProviderPackManifest()).digest;
  } catch {
    // A development server may have no bundled manifest. Absence is not a rollout.
    return null;
  }
}

export function requiresProviderPack(remote: boolean, kind: unknown) {
  return remote && (kind === "opencode" || kind === "acpx");
}

export async function resolveProviderArtifactIdentity(db: Db, agent: Pick<typeof agents.$inferSelect,
  "companyId" | "adapterType" | "adapterConfig">, environmentId: string | null, providerPackDigest: string | null,
  leaseImage?: unknown): Promise<ProviderArtifactIdentity> {
  const { resolveSandboxAdapterType } = await import("./environment-runtime.js");
  const { environmentService } = await import("./environments.js");
  const { harnessRunnerImageIdentity } = await import("./agent-harness-verification.js");
  const sandboxAdapterType = resolveSandboxAdapterType(agent.adapterType, agent.adapterConfig);
  const service = environmentService(db);
  const owners = environmentId ? await service.listBoundCompanyIds(environmentId) : [];
  const environment = environmentId && (!owners.length || owners.includes(agent.companyId)) ? await service.getById(environmentId) : null;
  if (environment?.status !== "active") providerPackDigest = null;
  const config = environment?.config;
  let runtimeImageDigest: string | null = null;
  if (environment?.status === "active" && config) {
    if (config.provider === "kubernetes") {
      const adapters = Array.isArray(config.adapters) ? config.adapters : [];
      const selected = adapters.find(row => row?.adapterType === sandboxAdapterType)
        ?? adapters.find(row => row?.adapterType === "paperclip_runner");
      const image = leaseImage ?? selected?.runtimeImage;
      const ref = typeof image === "string" ? image.trim() : "";
      runtimeImageDigest = harnessRunnerImageIdentity(ref).imageDigest ?? (/^[^@\s]+$/.test(ref) ? ref : null);
    } else if (environment.driver === "sandbox") {
      const { sandboxBinding } = await import("./environment-probe.js");
      const binding = await sandboxBinding(db, environment, agent.companyId).catch(() => null);
      runtimeImageDigest = binding?.qualifiedSnapshotId ?? harnessRunnerImageIdentity(binding?.image).imageDigest;
    }
  }
  return { environmentId, environmentName: environment?.name ?? null, sandboxAdapterType, providerPackDigest, runtimeImageDigest };
}

export class PreTurnArtifactError extends Error {
  constructor(cause: unknown, readonly identity: ProviderArtifactIdentity, readonly failureCheck: string | null) {
    super(cause instanceof Error ? cause.message : PROVIDER_ARTIFACT_INCOMPATIBLE_CODE, { cause });
  }
}

export async function preTurnArtifactError(db: Db, binding: { companyId: string; agentId: string; runId: string },
  cause: unknown, environmentId: string | null, needsPack: boolean, path?: string | null, selectedDigest?: string) {
  const { agents, heartbeatRuns, environmentLeases } = await import("@paperclipai/db");
  const { and, desc, eq } = await import("drizzle-orm");
  const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, binding.companyId), eq(agents.id, binding.agentId)));
  if (!agent) return cause;
  const [lease] = await db.select().from(environmentLeases).where(and(eq(environmentLeases.companyId, binding.companyId),
    eq(environmentLeases.heartbeatRunId, binding.runId))).orderBy(desc(environmentLeases.acquiredAt)).limit(1);
  const [run] = await db.select({ context: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, binding.companyId), eq(heartbeatRuns.id, binding.runId)));
  const snapshot = run?.context?.paperclipEnvironment as { id?: string } | undefined;
  const id = environmentId ?? lease?.environmentId ?? snapshot?.id ?? null;
  const digest = needsPack ? selectedDigest ?? await activeProviderPackDigest(path ?? undefined) : null;
  const identity = await resolveProviderArtifactIdentity(db, agent, id, digest,
    lease?.environmentId === id ? lease.metadata?.image : undefined);
  const check = (cause as { failureCheck?: unknown })?.failureCheck;
  return new PreTurnArtifactError(cause, identity, typeof check === "string" && /^[A-Za-z0-9_.:,@/-]{1,100}$/.test(check) ? check : null);
}

export function artifactRecoveryWake(action: { sourceIssueId: string; cause: string; evidence: Record<string, unknown> }) {
  const recovery = action.evidence.providerArtifactAutoRecovery as { attemptedDigest?: unknown } | undefined;
  if (action.cause !== PROVIDER_ARTIFACT_INCOMPATIBLE_CODE || typeof recovery?.attemptedDigest !== "string") return null;
  return { reason: "provider_artifact_digest_changed",
    idempotencyKey: `execution-reconciliation:provider-artifact:${action.sourceIssueId}:${recovery.attemptedDigest}` };
}

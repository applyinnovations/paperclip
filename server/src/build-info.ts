/**
 * Non-secret build and capability metadata for release verification
 * (APP-6426).
 *
 * Release verifiers in tenant sandboxes cannot reach `/api/health`, so the
 * same public fields it reports (`commit`, `version`, `bootstrapStatus`,
 * `hostedGoogleAiLoginSupported`) are exported here two other ways:
 * - `paperclip_build_info{commit,version,bootstrap_status,hosted_google_ai_login_supported} 1`
 *   on the opt-in `/metrics` listener (Mimir), and
 * - one structured `info` log line at startup readiness (Loki).
 *
 * Every value is bounded and public: a git SHA, the server version, a
 * two-state bootstrap status and a boolean. Never add secrets, tokens, hosts
 * or PII here.
 */
import type { Db } from "@paperclipai/db";
import { instanceUserRoles } from "@paperclipai/db";
import type { DeploymentExposure, DeploymentMode } from "@paperclipai/shared";
import { count, sql } from "drizzle-orm";
import { Gauge, type Registry } from "@prometheus-io/client";
import { getServerInfoSnapshot } from "./server-info.js";
import { serverVersion } from "./version.js";
import { isCloudManagedInstance, type CloudInstanceEnv } from "./services/cloud-instance.js";
import { supportsHostedGoogleAiLogin } from "./services/local-ai-login-policy.js";

export type BuildInfoBootstrapStatus = "ready" | "bootstrap_pending" | "unknown";

export interface BuildInfo {
  commit: string;
  version: string;
  bootstrapStatus: BuildInfoBootstrapStatus;
  hostedGoogleAiLoginSupported: boolean;
  deploymentMode: DeploymentMode;
}

export interface BuildInfoSource {
  deploymentMode: DeploymentMode;
  deploymentExposure: DeploymentExposure;
  db?: Db | null;
  env?: CloudInstanceEnv;
  /** Test seams; default to the running server's values. */
  commit?: () => string | null;
  version?: string;
}

const MAX_LABEL_LENGTH = 64;

function boundedLabel(value: string | null | undefined): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, MAX_LABEL_LENGTH) : "unknown";
}

function defaultCommit(): string | null {
  const git = getServerInfoSnapshot().git;
  return git.available ? git.fullSha : null;
}

/**
 * The bootstrap status `/api/health` reports (see `routes/health.ts`): only a
 * self-hosted authenticated instance waits for its first instance admin.
 */
export async function readBootstrapStatus(
  db: Db,
  deploymentMode: DeploymentMode,
  env: CloudInstanceEnv = process.env,
): Promise<"ready" | "bootstrap_pending"> {
  if (deploymentMode !== "authenticated" || isCloudManagedInstance(env)) return "ready";
  const roleCount = await db
    .select({ count: count() })
    .from(instanceUserRoles)
    .where(sql`${instanceUserRoles.role} = 'instance_admin'`)
    .then((rows) => Number(rows[0]?.count ?? 0));
  return roleCount > 0 ? "ready" : "bootstrap_pending";
}

/** Reads the current build info. A failed database read reports `unknown`. */
export async function readBuildInfo(source: BuildInfoSource): Promise<BuildInfo> {
  let bootstrapStatus: BuildInfoBootstrapStatus = "unknown";
  if (source.db) {
    bootstrapStatus = await readBootstrapStatus(source.db, source.deploymentMode, source.env)
      .catch(() => "unknown" as const);
  } else if (source.deploymentMode !== "authenticated" || isCloudManagedInstance(source.env)) {
    bootstrapStatus = "ready";
  }
  return {
    commit: boundedLabel((source.commit ?? defaultCommit)()),
    version: boundedLabel(source.version ?? serverVersion),
    bootstrapStatus,
    hostedGoogleAiLoginSupported: supportsHostedGoogleAiLogin(source),
    deploymentMode: source.deploymentMode,
  };
}

/** Registers `paperclip_build_info` on the process metrics registry. */
export function registerBuildInfoMetrics(registry: Registry, source: BuildInfoSource): void {
  new Gauge({
    name: "paperclip_build_info",
    help: "Always 1, labelled by the running server's commit, version, bootstrap status and hosted Google AI login support.",
    labelNames: ["commit", "version", "bootstrap_status", "hosted_google_ai_login_supported"],
    registers: [registry],
    async collect() {
      const info = await readBuildInfo(source);
      // One series at a time: a bootstrap_pending -> ready change replaces it.
      this.reset();
      this.set({
        commit: info.commit,
        version: info.version,
        bootstrap_status: info.bootstrapStatus,
        hosted_google_ai_login_supported: info.hostedGoogleAiLoginSupported ? "true" : "false",
      }, 1);
    },
  });
}

type InfoLogger = { info: (fields: Record<string, unknown>, message: string) => void };

/** Emits the single structured startup line carrying the build info. */
export async function logStartupBuildInfo(log: InfoLogger, source: BuildInfoSource): Promise<BuildInfo> {
  const info = await readBuildInfo(source);
  log.info({ event: "paperclip_build_info", ...info }, "paperclip build info");
  return info;
}

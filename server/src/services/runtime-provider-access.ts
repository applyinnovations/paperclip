import { and, eq } from "drizzle-orm";
import { agents, heartbeatRuns, runIdentityContexts, type Db } from "@paperclipai/db";
import { deriveAgentUrlKey } from "@paperclipai/shared";
import {
  agentGitHubTokenProfile,
  DEFAULT_GITHUB_TOKEN_SECRET_NAMES,
  resolveManagedGitHubIdentitySelection,
} from "./git-credentials.js";
import { githubAppInstallationTokenSource } from "./github-app-installation-credentials.js";
import { secretService } from "./secrets.js";
import {
  configuredRunMcpServers,
  runMcpServerApplies,
  sharedRunMcpTokenCache,
  type RunMcpServerConfig,
} from "./run-mcp-servers.js";

/**
 * Provider access that agents already receive at runtime but that is not a
 * `toolConnections` row: an operator-run MCP server (PAPERCLIP_RUN_MCP_SERVERS_FILE)
 * or the operator's GitHub App (git and gh credentials).
 *
 * Verify existing access only. This never installs tools, grants access, or
 * adopts an identity. Each source is checked with its own credential: the
 * run-MCP upstream token and the GitHub App installation token must both be
 * obtainable right now, so a configured but broken source is not "usable".
 */
export type RuntimeProviderAccess =
  | { kind: "run_mcp_server"; serviceSlug: string; serverName: string }
  | { kind: "github_app"; serviceSlug: "github" };

export type RuntimeProviderAccessDeps = {
  runMcpServers?: () => readonly RunMcpServerConfig[];
  runMcpTokens?: { get(server: RunMcpServerConfig): Promise<{ token: string } | { reason: string }> };
  githubApp?: Pick<ReturnType<typeof githubAppInstallationTokenSource>, "resolve">
    & Partial<Pick<ReturnType<typeof githubAppInstallationTokenSource>, "configured">>;
  githubSecrets?: { getByName(companyId: string, name: string): Promise<unknown> };
};

let defaultDeps: RuntimeProviderAccessDeps | null = null;

/** Test seam: replace process-wide sources (servers, token caches, GitHub App). */
export function setRuntimeProviderAccessDepsForTests(deps: RuntimeProviderAccessDeps | null) {
  defaultDeps = deps;
}

export async function findRuntimeProviderAccess(
  db: Db,
  input: {
    companyId: string;
    agentId: string;
    serviceSlug: string;
    /** The responsible user the agent's runs act for; selects its managed GitHub identity. */
    responsibleUserId?: string | null;
    /** The run that asked, when one is live: a run identity context replaces runtime selection. */
    runId?: string | null;
  },
  deps: RuntimeProviderAccessDeps = defaultDeps ?? {},
): Promise<RuntimeProviderAccess | null> {
  const serviceSlug = input.serviceSlug.trim().toLowerCase();
  if (!serviceSlug) return null;
  const servers = (deps.runMcpServers ?? (() => configuredRunMcpServers()))()
    .filter((server) => server.name === serviceSlug);
  if (servers.length > 0) {
    const [agent] = await db.select({ name: agents.name }).from(agents)
      .where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)));
    const agentUrlKey = agent ? deriveAgentUrlKey(agent.name, input.agentId) : null;
    const server = agentUrlKey
      ? servers.find((candidate) => runMcpServerApplies(candidate, { companyId: input.companyId, agentUrlKey }))
      : undefined;
    if (server) {
      const token = await (deps.runMcpTokens ?? sharedRunMcpTokenCache()).get(server);
      if ("token" in token) return { kind: "run_mcp_server", serviceSlug, serverName: server.name };
    }
  }
  if (serviceSlug === "github" && (await findOperatorGitHubAppRoute(db, input, deps))?.tokenAvailable) {
    return { kind: "github_app", serviceSlug: "github" };
  }
  return null;
}

/**
 * The company's operator GitHub App is the GitHub route runtime selects for
 * this agent: it is configured for the company and no personal or dedicated
 * managed GitHub identity or company token secret comes first. Unlike
 * `findRuntimeProviderAccess`, a configured App counts even when it cannot
 * mint an installation token right now, so a transient GitHub or key fault is
 * reported as a tooling fault, never as a reason to ask for a personal token.
 */
export async function findOperatorGitHubAppRoute(
  db: Db,
  input: { companyId: string; agentId: string; responsibleUserId?: string | null; runId?: string | null },
  deps: RuntimeProviderAccessDeps = defaultDeps ?? {},
): Promise<{ tokenAvailable: boolean } | null> {
  // Non-minting and DB-free, so a company without the App never queries the run.
  const source = deps.githubApp ?? githubAppInstallationTokenSource();
  if (source.configured && !source.configured(input.companyId)) return null;
  // Every profile: a run identity context replaces runtime selection, and its
  // export policy can deny credentials the App could still mint.
  const identity = await runIdentityContextGitHubRoute(db, input);
  if (identity === "denied") return null;
  const profile = await agentGitHubTokenProfile(db, input.companyId, input.agentId);
  // Down-scoped profiles only ever use the App.
  if (profile === "write" && !await githubAppIsSelectedForWrite(db, identity ?? input, deps)) return null;
  const app = await source.resolve(input.companyId, { profile });
  if (app.status === "not_applicable") return null;
  return { tokenAvailable: app.status === "available" };
}

/**
 * `createGitRemoteAuthProvider` routes a run with an identity context through
 * `resolveGitHubOperationCredentials` for every token profile. That path checks
 * the run's credential export policy first, then a managed identity for the
 * context's own responsible user (none for a company default, and never a
 * standing delegation), then the App. Mirror it without resolving any credential:
 * `null` means no identity context, `"denied"` means the policy refuses the run.
 */
async function runIdentityContextGitHubRoute(db: Db, input: { companyId: string; agentId: string; runId?: string | null }) {
  if (!input.runId) return null;
  const [run] = await db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
    nativeIssueId: heartbeatRuns.nativeIssueId, contextSnapshot: heartbeatRuns.contextSnapshot,
    contextId: heartbeatRuns.activeIdentityContextId }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)));
  if (!run?.contextId) return null;
  const [context] = await db.select({ cause: runIdentityContexts.cause, responsibleUserId: runIdentityContexts.responsibleUserId })
    .from(runIdentityContexts)
    .where(and(eq(runIdentityContexts.id, run.contextId), eq(runIdentityContexts.companyId, input.companyId)));
  if (!context || run.agentId !== input.agentId) return "denied" as const;
  // Shared with credential export so readiness cannot drift from what runtime exports.
  const { allowsGitHubCredentialExport } = await import("./github-operation-credentials.js");
  if (!await allowsGitHubCredentialExport(db, run)) return "denied" as const;
  return {
    companyId: input.companyId, agentId: input.agentId, allowStandingDelegation: false,
    responsibleUserId: context.cause === "company_default" ? null : context.responsibleUserId ?? null,
  };
}

/**
 * Mirror `createGitRemoteAuthProvider`'s write-profile source order without
 * resolving any credential: the App is only "the" GitHub access when runtime
 * would pick it. A configured managed identity (which fails closed when it
 * needs reconnecting) or a company token secret both come first.
 */
async function githubAppIsSelectedForWrite(
  db: Db,
  input: { companyId: string; agentId: string; responsibleUserId?: string | null; allowStandingDelegation?: boolean },
  deps: RuntimeProviderAccessDeps,
) {
  const managed = await resolveManagedGitHubIdentitySelection(db, input.companyId, {
    responsibleUserId: input.responsibleUserId ?? null, agentId: input.agentId,
    ...(input.allowStandingDelegation === false ? { allowStandingDelegation: false } : {}),
  });
  if (managed.configured) return false;
  const secrets = deps.githubSecrets ?? secretService(db);
  for (const name of DEFAULT_GITHUB_TOKEN_SECRET_NAMES) {
    if (await Promise.resolve(secrets.getByName(input.companyId, name)).catch(() => null)) return false;
  }
  return true;
}

export function runtimeProviderAccessDescription(access: RuntimeProviderAccess, serviceName: string) {
  return access.kind === "run_mcp_server"
    ? `${serviceName} is already connected for this agent through the operator-run MCP server "${access.serverName}".`
    : `${serviceName} is already connected for this company through the operator GitHub App; git and gh in your runs use it.`;
}

/** Agent-facing guidance: the provider is connected, so a failure is not a missing connection. */
export function runtimeProviderAccessInstruction(access: RuntimeProviderAccess, serviceName: string) {
  if (access.kind === "github_app") return operatorGitHubAppInstruction({ tokenAvailable: true }, serviceName);
  return `${runtimeProviderAccessDescription(access, serviceName)} Do not ask the user to connect it and do not request `
    + `a provider choice. If a ${serviceName} call failed, treat it as a runtime, MCP or credential fault: retry once, `
    + `then report the exact error on the task instead of requesting a connection.`;
}

/** Agent-facing guidance when the operator GitHub App is the company's GitHub route. */
export function operatorGitHubAppInstruction(route: { tokenAvailable: boolean }, serviceName = "GitHub") {
  return (route.tokenAvailable
    ? `${runtimeProviderAccessDescription({ kind: "github_app", serviceSlug: "github" }, serviceName)}`
    : `${serviceName} is managed for this company through the operator GitHub App; git and gh in your runs use it. `
      + "The App could not issue an installation token just now.")
    + ` Do not ask the board or the user to connect ${serviceName}, for a personal GitHub access token (PAT), or for `
    + `a provider choice. If a ${serviceName}, git or gh call failed, treat it as a runtime, MCP or credential fault: `
    + "retry once, then report the exact error on the task. If git or gh authentication still fails in your sandbox, "
    + "block this task on a tooling issue for whoever maintains your runtime tooling (for example your CTO), "
    + "never on a request for a personal token.";
}

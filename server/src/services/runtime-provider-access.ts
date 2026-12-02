import { and, eq } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import { deriveAgentUrlKey } from "@paperclipai/shared";
import { agentGitHubTokenProfile } from "./git-credentials.js";
import { githubAppInstallationTokenSource } from "./github-app-installation-credentials.js";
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
  githubApp?: Pick<ReturnType<typeof githubAppInstallationTokenSource>, "resolve">;
};

let defaultDeps: RuntimeProviderAccessDeps | null = null;

/** Test seam: replace process-wide sources (servers, token caches, GitHub App). */
export function setRuntimeProviderAccessDepsForTests(deps: RuntimeProviderAccessDeps | null) {
  defaultDeps = deps;
}

export async function findRuntimeProviderAccess(
  db: Db,
  input: { companyId: string; agentId: string; serviceSlug: string },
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
  if (serviceSlug === "github") {
    const profile = await agentGitHubTokenProfile(db, input.companyId, input.agentId);
    const app = await (deps.githubApp ?? githubAppInstallationTokenSource()).resolve(input.companyId, { profile });
    if (app.status === "available") return { kind: "github_app", serviceSlug: "github" };
  }
  return null;
}

export function runtimeProviderAccessDescription(access: RuntimeProviderAccess, serviceName: string) {
  return access.kind === "run_mcp_server"
    ? `${serviceName} is already connected for this agent through the operator-run MCP server "${access.serverName}".`
    : `${serviceName} is already connected for this company through the operator GitHub App; git and gh in your runs use it.`;
}

/** Agent-facing guidance: the provider is connected, so a failure is not a missing connection. */
export function runtimeProviderAccessInstruction(access: RuntimeProviderAccess, serviceName: string) {
  return `${runtimeProviderAccessDescription(access, serviceName)} Do not ask the user to connect it and do not request `
    + `a provider choice. If a ${serviceName} call failed, treat it as a runtime, MCP or credential fault: retry once, `
    + `then report the exact error on the task instead of requesting a connection.`;
}

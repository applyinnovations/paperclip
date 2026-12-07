import { createHash } from "node:crypto";
import { githubBrokerEnvironment } from "@paperclipai/adapter-utils/github-launcher";
import { cleanupGitHubOperationLaunchers, prepareGitHubOperationLaunchers } from "@paperclipai/adapter-utils/execution-target";
import { githubAppForCompany, readGitHubAppsConfig } from "./github-app-config.js";

/**
 * Whether a run has a managed GitHub identity the credential broker can serve.
 *
 * Upstream only counts GitHub tool connections. This fork also brokers the
 * operator-owned GitHub App (github-app-installation-credentials.ts), and a
 * company may rely on that App alone, with no GitHub connection at all. Without
 * this, native (paperclip_runner) sandbox runs in such a company were staged
 * with anonymous, token-free launchers and could not push or use `gh`, while
 * every other adapter got the App token through its run-scoped broker (APP-4606).
 */
export function withOperatorGitHubApp<T extends { configured: boolean }>(
  selection: T,
  companyId: string,
  env: NodeJS.ProcessEnv = process.env,
  readConfigFile?: (file: string) => string,
): T {
  if (selection.configured) return selection;
  const apps = readGitHubAppsConfig(env, readConfigFile);
  if (apps.status !== "enabled" || !githubAppForCompany(apps.config, companyId)) return selection;
  return { ...selection, configured: true };
}

type LauncherInput = Parameters<typeof prepareGitHubOperationLaunchers>[0];

export async function prepareHeartbeatGitHubLaunchers(
  input: LauncherInput & {
    native: boolean;
    githubConfigured: boolean;
    agentId: string;
    brokerUrl: string;
    createBrokerToken: () => string;
  },
  prepareLaunchers = prepareGitHubOperationLaunchers,
  cleanupLaunchers = cleanupGitHubOperationLaunchers,
) {
  if (input.target?.kind === "remote" && input.target.transport === "sandbox" && input.target.runnerTask) {
    // Provider-owned tasks decide their own runtime layout and command environment.
    return { env: githubBrokerEnvironment(input.env, {
      url: input.githubConfigured ? input.brokerUrl : "",
      token: input.githubConfigured ? input.createBrokerToken() : "",
    }), cleanupLocation: null };
  }
  // Native configured access is owned by the provider session supervisor.
  // Defer staging until it has acquired that session; never mutate a live
  // process's authorization from heartbeat preparation.
  if (input.native && input.githubConfigured) {
    return { env: githubBrokerEnvironment(input.env, { url: "", token: "" }), cleanupLocation: null };
  }
  // An unconfigured sandbox has no managed GitHub identity to broker. Its
  // token-free wrappers still isolate image credentials, but may live as long
  // as the workspace so a warm provider never inherits a deleted run path.
  // Other adapter paths retain their run-scoped capability/retirement rules.
  const anonymous = input.native && !input.githubConfigured &&
    input.target?.kind === "remote" && input.target.transport === "sandbox";
  const location = {
    runId: anonymous
      ? `anonymous-${input.agentId}-${createHash("sha256").update(input.env.PATH ?? "").digest("hex").slice(0, 16)}`
      : input.runId,
    target: input.target,
  };
  const env = githubBrokerEnvironment(input.env, {
    url: anonymous ? "" : input.brokerUrl,
    token: anonymous ? "" : input.createBrokerToken(),
  });
  try {
    return {
      env: await prepareLaunchers({ ...location, cwd: input.cwd, env, ...(anonymous ? { anonymous: true } : {}) }),
      cleanupLocation: anonymous ? null : location,
    };
  } catch (error) {
    // The caller cannot retain a cleanup location until staging returns. Clean
    // partial run-specific files here, preserving the original staging failure.
    // Anonymous files may still belong to a live warm provider; never delete them.
    if (!anonymous) await cleanupLaunchers(location).catch(() => undefined);
    throw error;
  }
}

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

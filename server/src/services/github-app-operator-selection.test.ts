import { describe, expect, it, vi } from "vitest";
import { withOperatorGitHubApp } from "./github-app-operator-selection.js";
import { prepareHeartbeatGitHubLaunchers } from "./heartbeat-github-launchers.js";

const target = { kind: "remote" as const, transport: "sandbox" as const, providerKey: "daytona", remoteCwd: "/workspace" };

describe("operator GitHub App counts as a managed GitHub identity (APP-4606 / APP-4822)", () => {
  const company = "904b4bc1-a977-4776-adf0-a6bd7fb5810a";
  const other = "0b6f3c0e-1c1d-4c39-9d43-6a3f9d1c2e01";
  const appsFile = JSON.stringify({
    apps: [
      {
        companyId: company,
        appId: "5462605",
        installationId: "175009740",
        privateKeyFile: "/var/run/github-apps/apply/private-key.pem",
      },
    ],
  });
  const env = { PAPERCLIP_GITHUB_APPS_FILE: "/etc/paperclip/github-apps.json" };
  const read = () => appsFile;

  it("marks an App-only company configured so native runs are brokered", () => {
    expect(withOperatorGitHubApp({ configured: false }, company, env, read)).toEqual({ configured: true });
  });

  it("leaves companies without an App, and existing connection selections, unchanged", () => {
    const connection = { configured: true, identitySource: "dedicated" as const };
    expect(withOperatorGitHubApp(connection, company, env, read)).toBe(connection);
    expect(withOperatorGitHubApp({ configured: false }, other, env, read)).toEqual({ configured: false });
    expect(withOperatorGitHubApp({ configured: false }, company, {}, read)).toEqual({ configured: false });
  });

  it("never mutates the connection-only selection object used by useHostGitHub", () => {
    const connectionSelection = { configured: false };
    const brokeredSelection = withOperatorGitHubApp(connectionSelection, company, env, read);
    expect(connectionSelection.configured).toBe(false);
    expect(brokeredSelection.configured).toBe(true);
  });

  it("never stages an anonymous native sandbox launcher for an App-only company", async () => {
    const prepare = vi.fn(async (input) => input.env);
    const result = await prepareHeartbeatGitHubLaunchers(
      {
        native: true,
        githubConfigured: withOperatorGitHubApp({ configured: false }, company, env, read).configured,
        agentId: "engineer",
        runId: "run",
        target,
        cwd: "/workspace",
        env: {},
        brokerUrl: "https://paperclip.test",
        createBrokerToken: () => "run-capability",
      },
      prepare,
    );
    // Deferred to the native session supervisor, which stages run-scoped brokered launchers.
    expect(prepare).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("anonymous-");
  });
});

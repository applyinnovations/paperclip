import { expect, it } from "vitest";
import { codexShellEnvironmentKeys } from "./codex-shell-environment.js";

it("admits assigned service secrets by name while retaining unassigned secret exclusions", () => {
  const assigned = { SLACK_BOT_TOKEN: "slack-canary", SERVICE_API_KEY: "key-canary", APP_SECRET: "secret-canary" };
  const names = codexShellEnvironmentKeys({ ...assigned, HOST_API_TOKEN: "host-canary" }, assigned, false);
  expect(names).toEqual(expect.arrayContaining(Object.keys(assigned)));
  expect(names).not.toContain("HOST_API_TOKEN");
  for (const value of Object.values(assigned)) expect(JSON.stringify(names)).not.toContain(value);
});

it("keeps Codex authentication, observability and runtime transports out of the service-secret opt-in", () => {
  const configured = {
    SLACK_BOT_TOKEN: "assigned", OPENAI_API_KEY: "openai", CODEX_API_KEY: "codex",
    PAPERCLIP_AI_PROVIDER_KEY: "managed", OTEL_EXPORTER_OTLP_HEADERS: "authorization=export",
    PAPERCLIP_NATIVE_MCP_TOKEN: "mcp",
  };
  const names = codexShellEnvironmentKeys(configured, configured, true);
  expect(names).toContain("SLACK_BOT_TOKEN");
  for (const key of Object.keys(configured).filter(key => key !== "SLACK_BOT_TOKEN")) expect(names).not.toContain(key);
});

it("does not turn a configured glob into permission to inherit other secrets", () => {
  const configured = { "*TOKEN*": "wildcard", "SERVICE[AB]_KEY": "pattern" };
  const names = codexShellEnvironmentKeys({ ...configured, HOST_TOKEN: "host" }, configured, true);
  expect(names).not.toContain("*TOKEN*");
  expect(names).not.toContain("SERVICE[AB]_KEY");
  expect(names).not.toContain("HOST_TOKEN");
});

it("removes the secret opt-in when a binding is removed or has not been resolved", () => {
  const environment = { SLACK_BOT_TOKEN: "old-provider-environment" };
  expect(codexShellEnvironmentKeys(environment, {}, false)).not.toContain("SLACK_BOT_TOKEN");
  expect(codexShellEnvironmentKeys(environment, { SLACK_BOT_TOKEN: { type: "secret_ref" } }, false)).not.toContain("SLACK_BOT_TOKEN");
  expect(codexShellEnvironmentKeys(environment, {}, true)).not.toContain("SLACK_BOT_TOKEN");
});

it("passes the run's GitHub broker capability so the gh and git launchers can fetch its credential", () => {
  const environment = { PAPERCLIP_GITHUB_BROKER_URL: "https://paperclip.example", PAPERCLIP_GITHUB_BROKER_TOKEN: "capability", PAPERCLIP_GITHUB_BRIDGE_TOKEN: "" };
  const names = codexShellEnvironmentKeys(environment, environment, true);
  expect(names).toEqual(expect.arrayContaining(["PAPERCLIP_GITHUB_BROKER_URL", "PAPERCLIP_GITHUB_BROKER_TOKEN"]));
  expect(names).not.toContain("PAPERCLIP_GITHUB_BRIDGE_TOKEN");
  expect(JSON.stringify(names)).not.toContain("capability");
});

it("passes only host GOOGLE_APPLICATION_CREDENTIALS through when the launch env leaves it unset (APP-724)", () => {
  const host = { GOOGLE_APPLICATION_CREDENTIALS: "/var/run/pod/adc.json", GOOGLE_API_KEY: "host-key", DATABASE_URL: "postgres://host" };
  const names = codexShellEnvironmentKeys({}, {}, false, host);
  expect(names).toContain("GOOGLE_APPLICATION_CREDENTIALS");
  expect(names).not.toContain("GOOGLE_API_KEY");
  expect(names).not.toContain("DATABASE_URL");
  expect(JSON.stringify(names)).not.toContain("/var/run/pod");
  // Remote launches pass no host env; an empty host value adds nothing.
  expect(codexShellEnvironmentKeys({}, {}, false)).not.toContain("GOOGLE_APPLICATION_CREDENTIALS");
  expect(codexShellEnvironmentKeys({}, {}, false, { GOOGLE_APPLICATION_CREDENTIALS: "" })).not.toContain("GOOGLE_APPLICATION_CREDENTIALS");
});

it.each([false, true])("keeps certificate-trust names allowed before sandbox values exist (identity %s)", (identity) => {
  const names = codexShellEnvironmentKeys({}, {}, identity);
  expect(names).toEqual(expect.arrayContaining([
    "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS", "DENO_CERT", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
  ]));
  expect(names).not.toContain("OPENAI_API_KEY");
});

it("lists GOOGLE_APPLICATION_CREDENTIALS for remote targets whose env is unknown here (APP-1418)", () => {
  const names = codexShellEnvironmentKeys({ GOOGLE_API_KEY: "" }, {}, false, "execution-target");
  expect(names).toContain("GOOGLE_APPLICATION_CREDENTIALS");
  expect(names).not.toContain("GOOGLE_API_KEY");
  expect(names).not.toContain("GOOGLE_CLOUD_ACCESS_TOKEN");
  expect(names).not.toContain("DATABASE_URL");
  // A launch-env value, including the "" blank, is listed because it is set, not ambient.
  expect(codexShellEnvironmentKeys({ GOOGLE_APPLICATION_CREDENTIALS: "" }, {}, false, "execution-target"))
    .toContain("GOOGLE_APPLICATION_CREDENTIALS");
});

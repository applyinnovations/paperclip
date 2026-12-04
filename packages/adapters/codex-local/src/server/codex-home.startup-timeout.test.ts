import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import { writeManagedCodexMcpConfig } from "./codex-home.js";

// APP-2929: kept out of codex-home.test.ts so this fork change edits no upstream test file.
describe("writeManagedCodexMcpConfig startup timeout", () => {
  it("writes startup_timeout_sec only for gateways that ask for a longer MCP startup", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-codex-mcp-config-"));
    try {
      const { configPath } = await writeManagedCodexMcpConfig({
        codexHome: root,
        apiBaseUrl: "https://paperclip.example",
        gateways: [
          { name: "grafana", endpointPath: "/api/run-mcp/grafana", bearerToken: "run-jwt", startupTimeoutSec: 120 },
          { name: "plain", endpointPath: "/api/tool-gateway/gateways/plain/mcp", bearerToken: "plain-token" },
        ],
      });
      const parsed = parseToml(await fs.readFile(configPath, "utf8")) as { mcp_servers: Record<string, Record<string, unknown>> };
      expect(parsed.mcp_servers.grafana).toMatchObject({ url: "https://paperclip.example/api/run-mcp/grafana", startup_timeout_sec: 120 });
      expect(parsed.mcp_servers.plain).not.toHaveProperty("startup_timeout_sec");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

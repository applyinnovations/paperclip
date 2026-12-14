#!/usr/bin/env node
// Deterministic stand-in for the pinned `agy acp` client during a prompt-free
// Google credential refresh (`initialize` + `session/new`, no model call). It
// never touches the network. argv[2] is the JSON behaviour chosen by
// fake-antigravity-runtime.ts; the remaining arguments are the pinned launch
// arguments (`acp --gemini-dir <home> --disable-telemetry`).
//   version  the runtime version reported by `initialize`
//   rotate   refresh token the client writes back (default: the staged one)
//   email    account the fresh sign-in reports; null omits it
//   fail     Google refuses the refresh: `session/new` returns an error
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const behaviour = JSON.parse(process.argv[2]);
const home = process.argv[process.argv.indexOf("--gemini-dir") + 1];
const tokenPath = join(home, "antigravity-cli", "antigravity-oauth-token");
const write = message => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

const lines = createInterface({ input: process.stdin });
lines.on("line", line => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    write({ id: message.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: behaviour.version } } });
    return;
  }
  if (message.method !== "session/new") return;
  if (behaviour.fail) {
    write({ id: message.id, error: { code: -32000, message: "fixture Google outage" } });
    return;
  }
  const staged = JSON.parse(readFileSync(tokenPath, "utf8"));
  writeFileSync(tokenPath, JSON.stringify({
    token: {
      access_token: "fixture-access",
      token_type: "Bearer",
      refresh_token: behaviour.rotate ?? staged.token.refresh_token,
      expiry: "2099-01-01T00:00:00Z",
    },
    auth_method: "consumer",
    ...(behaviour.email ? { id_token_email: behaviour.email } : {}),
  }), { mode: 0o600 });
  write({ id: message.id, result: { sessionId: "fixture-refresh-session" } });
});
lines.on("close", () => process.exit(0));

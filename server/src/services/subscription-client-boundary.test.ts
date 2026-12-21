import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The only supported subscription readers are the authenticated clients.
// Check the methods that have historically grown HTTP fallbacks, including
// local login verification and identity refresh. Public API plans are separate.
const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const paths = [
  "server/src/services/ai-connection-usage.ts", "server/src/services/ai-account-identity.ts",
  "server/src/services/ai-connections.ts", "server/src/services/quota-windows.ts",
  "server/src/services/subscription-identity.ts", "server/src/services/subscription-refresh.ts",
  "server/src/services/local-ai-credentials.ts", "server/src/services/runner-subscription-reads.ts",
  "packages/adapters/codex-local/src/server/quota.ts", "packages/adapters/codex-local/src/cli/quota-probe.ts",
  "packages/paperclip-runner/src/drivers/acpx/antigravity-auth.ts",
  "packages/paperclip-runner/src/drivers/acpx/antigravity-quota.ts",
];
describe("subscription client boundary", () => {
  it.each(paths)("keeps private quota and profile routes out of %s", (path) => {
    const source = read(path);
    expect(source).not.toMatch(/backend-api|wham\/usage|api\/oauth\/(profile|usage)|oauth2?\/v\d\/userinfo|openidconnect\.googleapis|v1internal:/i);
    if (path.includes("/antigravity-") || path.includes("codex-local/") || path.includes("/subscription-")) {
      expect(source).not.toMatch(/\bfetch\s*\(|node:https?["']|\b(?:axios|undici)\b/);
    }
  });
});

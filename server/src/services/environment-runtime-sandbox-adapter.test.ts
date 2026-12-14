import { describe, expect, it } from "vitest";
import { resolveSandboxAdapterType } from "./environment-runtime.js";

describe("resolveSandboxAdapterType (APP-6358)", () => {
  it("maps paperclip_runner harnesses to harness-specific sandbox adapter keys", () => {
    expect(resolveSandboxAdapterType("paperclip_runner", { provider: "codex" })).toBe(
      "paperclip_runner_codex",
    );
    expect(resolveSandboxAdapterType("paperclip_runner", { model: "gpt-6.3-astra" })).toBe(
      "paperclip_runner_codex",
    );
    expect(resolveSandboxAdapterType("paperclip_runner", { provider: "acpx", acpxAgent: "codex" })).toBe(
      "paperclip_runner_codex",
    );
    expect(resolveSandboxAdapterType("paperclip_runner", { provider: "acpx", acpxAgent: "claude" })).toBe(
      "paperclip_runner_claude",
    );
    expect(resolveSandboxAdapterType("paperclip_runner", { provider: "acpx" })).toBe(
      "paperclip_runner_claude",
    );
    expect(resolveSandboxAdapterType("paperclip_runner", { provider: "acpx", acpxAgent: "antigravity" })).toBe(
      "paperclip_runner_antigravity",
    );
    expect(resolveSandboxAdapterType("paperclip_runner", { provider: "opencode" })).toBe(
      "paperclip_runner_opencode",
    );
  });

  it("falls back to literal paperclip_runner when adapterConfig is absent or harness is unknown", () => {
    expect(resolveSandboxAdapterType("paperclip_runner", null)).toBe("paperclip_runner");
    expect(resolveSandboxAdapterType("paperclip_runner", undefined)).toBe("paperclip_runner");
    expect(resolveSandboxAdapterType("paperclip_runner", { provider: "custom_unknown" })).toBe(
      "paperclip_runner",
    );
  });

  it("preserves non-paperclip_runner adapter types and empty values", () => {
    expect(resolveSandboxAdapterType("codex_local", { model: "gpt-6.2-sol" })).toBe("codex_local");
    expect(resolveSandboxAdapterType("claude_local", { model: "claude-opus-5-5" })).toBe("claude_local");
    expect(resolveSandboxAdapterType("  claude_local  ")).toBe("claude_local");
    expect(resolveSandboxAdapterType(null)).toBeNull();
    expect(resolveSandboxAdapterType(undefined)).toBeNull();
    expect(resolveSandboxAdapterType("   ")).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { readAgentRuntimeCapabilities } from "./agent-runtime-capabilities.js";
import { agentRuntimeConfigSchema } from "./validators/agent.js";

describe("agent runtime capabilities", () => {
  it("is off by default", () => {
    expect(readAgentRuntimeCapabilities({})).toBeNull();
    expect(readAgentRuntimeCapabilities(null)).toBeNull();
    expect(readAgentRuntimeCapabilities({ runtimeCapabilities: {} })).toBeNull();
    expect(readAgentRuntimeCapabilities({ runtimeCapabilities: { browser: false } })).toBeNull();
  });

  it("reads the browser opt-in", () => {
    expect(readAgentRuntimeCapabilities({ runtimeCapabilities: { browser: true } })).toEqual({ browser: true });
  });

  it("ignores a malformed value instead of turning anything on", () => {
    expect(readAgentRuntimeCapabilities({ runtimeCapabilities: { browser: "yes" } })).toBeNull();
    expect(readAgentRuntimeCapabilities({ runtimeCapabilities: true })).toBeNull();
  });

  it("validates runtimeConfig.runtimeCapabilities on the agent", () => {
    expect(agentRuntimeConfigSchema.safeParse({ runtimeCapabilities: { browser: true } }).success).toBe(true);
    expect(agentRuntimeConfigSchema.safeParse({ runtimeCapabilities: { browser: "yes" } }).success).toBe(false);
    expect(agentRuntimeConfigSchema.safeParse({ runtimeCapabilities: { gpu: true } }).success).toBe(false);
  });
});

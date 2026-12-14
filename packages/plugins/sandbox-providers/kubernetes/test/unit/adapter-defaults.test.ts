import { describe, it, expect } from "vitest";
import {
  getAdapterDefaults,
  buildAdapterEnv,
  resolveRunAdapterType,
  KNOWN_ADAPTER_TYPES,
  type AdapterDefaults,
} from "../../src/adapter-defaults.js";
import type { AdapterRegistryEntry } from "../../src/adapter-registry.js";

describe("adapter-defaults (built-in)", () => {
  it("returns defaults for claude_local", () => {
    const d = getAdapterDefaults("claude_local");
    expect(d.runtimeImage).toBe("ghcr.io/paperclipai/agent-runtime-claude:v1");
    expect(d.envKeys).toContain("ANTHROPIC_API_KEY");
    expect(d.allowFqdns).toContain("api.anthropic.com");
    expect(d.probeCommand).toEqual(["claude", "--version"]);
  });

  it("returns defaults for codex_local", () => {
    const d = getAdapterDefaults("codex_local");
    expect(d.runtimeImage).toBe("ghcr.io/paperclipai/agent-runtime-codex:v1");
    expect(d.envKeys).toContain("OPENAI_API_KEY");
    expect(d.probeCommand).toEqual(["codex", "--version"]);
  });

  it("throws on unknown adapter type", () => {
    expect(() => getAdapterDefaults("nonexistent_local")).toThrow(/unknown adapter type/i);
  });

  it("KNOWN_ADAPTER_TYPES contains all 6 supported adapters", () => {
    expect(KNOWN_ADAPTER_TYPES).toEqual(
      new Set([
        "claude_local",
        "codex_local",
        "gemini_local",
        "cursor_local",
        "opencode_local",
        "pi_local",
      ]),
    );
  });
});

describe("getAdapterDefaults", () => {
  it("returns built-in defaults when no registry is supplied", () => {
    const d = getAdapterDefaults("claude_local");
    expect(d.runtimeImage).toContain("agent-runtime-claude");
    expect(d.envKeys).toEqual(["ANTHROPIC_API_KEY"]);
    expect(d.defaultEnv).toBeUndefined();
  });

  it("throws on an unknown built-in type when no registry is supplied", () => {
    expect(() => getAdapterDefaults("nope")).toThrow(/Unknown adapter type/);
  });

  it("resolves from the supplied registry (replace semantics, not merge)", () => {
    const registry: AdapterRegistryEntry[] = [
      {
        adapterType: "opencode_local",
        enabled: true,
        runtimeImage: "registry.example/opencode:eu",
        envKeys: ["ANTHROPIC_API_KEY"],
        allowFqdns: [],
        probeCommand: ["opencode", "--version"],
        defaultEnv: { ANTHROPIC_BASE_URL: "http://bifrost:8080" },
      },
    ];
    const d = getAdapterDefaults("opencode_local", registry);
    expect(d.runtimeImage).toBe("registry.example/opencode:eu");
    expect(d.defaultEnv).toEqual({ ANTHROPIC_BASE_URL: "http://bifrost:8080" });
  });

  it("throws when the type is absent from a supplied registry", () => {
    const registry: AdapterRegistryEntry[] = [
      {
        adapterType: "opencode_local",
        enabled: true,
        runtimeImage: "x",
        envKeys: [],
        allowFqdns: [],
        probeCommand: ["x"],
      },
    ];
    expect(() => getAdapterDefaults("claude_local", registry)).toThrow(
      /not in the configured adapter registry/,
    );
  });

  it("throws when a supplied registry entry is missing runtimeImage", () => {
    const registry: AdapterRegistryEntry[] = [
      { adapterType: "opencode_local", enabled: true, envKeys: [], allowFqdns: [], probeCommand: ["x"] },
    ];
    expect(() => getAdapterDefaults("opencode_local", registry)).toThrow(
      /missing required runtime field: runtimeImage/,
    );
  });

  it("defaults the optional array fields to [] when the registry omits them", () => {
    const registry: AdapterRegistryEntry[] = [
      { adapterType: "opencode_local", enabled: true, runtimeImage: "img" },
    ];
    const d = getAdapterDefaults("opencode_local", registry);
    expect(d.envKeys).toEqual([]);
    expect(d.allowFqdns).toEqual([]);
    expect(d.probeCommand).toEqual([]);
  });

  it("selects harness-specific paperclip_runner_<harness> entries when configured", () => {
    const registry: AdapterRegistryEntry[] = [
      { adapterType: "paperclip_runner", enabled: true, runtimeImage: "img-default", allowFqdns: ["default.example"] },
      { adapterType: "paperclip_runner_codex", enabled: true, runtimeImage: "img-codex", allowFqdns: ["api.openai.com"], probeCommand: ["codex", "--version"] },
      { adapterType: "paperclip_runner_claude", enabled: true, runtimeImage: "img-claude", allowFqdns: ["api.anthropic.com"], probeCommand: ["claude", "--version"] },
      { adapterType: "paperclip_runner_antigravity", enabled: true, runtimeImage: "img-agy", allowFqdns: ["oauth2.googleapis.com"], probeCommand: ["agy", "--version"] },
    ];
    expect(getAdapterDefaults("paperclip_runner_codex", registry)).toMatchObject({
      runtimeImage: "img-codex",
      allowFqdns: ["api.openai.com"],
      probeCommand: ["codex", "--version"],
    });
    expect(getAdapterDefaults("paperclip_runner_claude", registry)).toMatchObject({
      runtimeImage: "img-claude",
      allowFqdns: ["api.anthropic.com"],
      probeCommand: ["claude", "--version"],
    });
    expect(getAdapterDefaults("paperclip_runner_antigravity", registry)).toMatchObject({
      runtimeImage: "img-agy",
      allowFqdns: ["oauth2.googleapis.com"],
      probeCommand: ["agy", "--version"],
    });
  });

  it("falls back to paperclip_runner when a harness-specific key is absent from the registry", () => {
    const registry: AdapterRegistryEntry[] = [
      { adapterType: "paperclip_runner", enabled: true, runtimeImage: "img-unified", allowFqdns: ["api.openai.com", "api.anthropic.com"] },
    ];
    expect(getAdapterDefaults("paperclip_runner_codex", registry).runtimeImage).toBe("img-unified");
    expect(getAdapterDefaults("paperclip_runner_claude", registry).runtimeImage).toBe("img-unified");
    expect(getAdapterDefaults("paperclip_runner_antigravity", registry).runtimeImage).toBe("img-unified");
    // Non-paperclip_runner adapters still must be explicitly present.
    expect(() => getAdapterDefaults("codex_local", registry)).toThrow(/not in the configured adapter registry/);
  });

  it("throws when neither paperclip_runner_<harness> nor paperclip_runner is configured", () => {
    const registry: AdapterRegistryEntry[] = [
      { adapterType: "codex_local", enabled: true, runtimeImage: "img-codex" },
    ];
    expect(() => getAdapterDefaults("paperclip_runner_codex", registry)).toThrow(
      /not in the configured adapter registry/,
    );
  });
});

describe("buildAdapterEnv", () => {
  it("layers process-env (secret) over defaultEnv (non-secret base)", () => {
    const defaults: AdapterDefaults = {
      runtimeImage: "x",
      envKeys: ["ANTHROPIC_API_KEY"],
      allowFqdns: [],
      probeCommand: ["x"],
      defaultEnv: { ANTHROPIC_BASE_URL: "http://bifrost:8080", ANTHROPIC_API_KEY: "should-be-overridden" },
    };
    const env = buildAdapterEnv(defaults, { ANTHROPIC_API_KEY: "sk-real" });
    expect(env).toEqual({
      ANTHROPIC_BASE_URL: "http://bifrost:8080",
      ANTHROPIC_API_KEY: "sk-real",
    });
  });

  it("omits process-env keys that are absent", () => {
    const defaults: AdapterDefaults = {
      runtimeImage: "x",
      envKeys: ["ANTHROPIC_API_KEY"],
      allowFqdns: [],
      probeCommand: ["x"],
    };
    expect(buildAdapterEnv(defaults, {})).toEqual({});
  });
});

describe("resolveRunAdapterType", () => {
  it("prefers the run/agent adapter when provided (mixed-harness env)", () => {
    expect(resolveRunAdapterType("pi_local", "opencode_local")).toBe("pi_local");
  });
  it("falls back to the environment default when the run adapter is missing/blank", () => {
    expect(resolveRunAdapterType(undefined, "opencode_local")).toBe("opencode_local");
    expect(resolveRunAdapterType(null, "opencode_local")).toBe("opencode_local");
    expect(resolveRunAdapterType("   ", "opencode_local")).toBe("opencode_local");
  });
  it("trims the run adapter", () => {
    expect(resolveRunAdapterType("  pi_local  ", "opencode_local")).toBe("pi_local");
  });
});

describe("loginAllowFqdns", () => {
  it("lists the sign-in token hosts for the subscription adapters only", () => {
    expect(getAdapterDefaults("claude_local").loginAllowFqdns).toEqual(["platform.claude.com"]);
    expect(getAdapterDefaults("codex_local").loginAllowFqdns).toEqual(["auth.openai.com"]);
    expect(getAdapterDefaults("opencode_local").loginAllowFqdns ?? []).toEqual([]);
  });

  it("comes from a configured registry entry, empty when the entry omits it", () => {
    expect(
      getAdapterDefaults("codex_local", [
        { adapterType: "codex_local", enabled: true, runtimeImage: "img", loginAllowFqdns: ["login.example.com"] },
      ]).loginAllowFqdns,
    ).toEqual(["login.example.com"]);
    expect(
      getAdapterDefaults("codex_local", [{ adapterType: "codex_local", enabled: true, runtimeImage: "img" }])
        .loginAllowFqdns,
    ).toEqual([]);
  });
});

import { describe, expect, it, vi } from "vitest";

const setAdapterDisabled = vi.fn();

const installedAdapters = vi.hoisted(() => ({
  list: [
    { type: "claude_local" },
    { type: "opencode_local" },
    { type: "pi_local" },
  ] as Array<{ type: string }>,
}));

vi.mock("../adapters/registry.js", async (orig) => ({
  ...(await orig()),
  listServerAdapters: () => installedAdapters.list,
}));

vi.mock("./adapter-plugin-store.js", () => ({
  listAdapterPlugins: () => [],
  setAdapterDisabled: (type: string, disabled: boolean) => setAdapterDisabled(type, disabled),
}));

const { reconcileAdapterAvailability } = await import("./adapter-registry-bootstrap.js");

describe("reconcileAdapterAvailability", () => {
  it("is a no-op when registry is null", () => {
    setAdapterDisabled.mockReset();
    expect(reconcileAdapterAvailability(null)).toEqual({ enabled: [], disabled: [] });
    expect(setAdapterDisabled).not.toHaveBeenCalled();
  });

  it("enables declared, disables everything else (e.g. drops claude_local)", () => {
    setAdapterDisabled.mockReset();
    const result = reconcileAdapterAvailability([
      { adapterType: "opencode_local", enabled: true },
    ]);
    expect(result.enabled).toEqual(["opencode_local"]);
    expect(result.disabled.sort()).toEqual(["claude_local", "pi_local"]);
    expect(setAdapterDisabled).not.toHaveBeenCalled();
  });

  it("throws when a declared adapter has no installed implementation", () => {
    setAdapterDisabled.mockReset();
    expect(() =>
      reconcileAdapterAvailability([{ adapterType: "ghost_adapter", enabled: true }]),
    ).toThrow(/no installed adapter: ghost_adapter/);
  });

  it("accepts harness-specific paperclip_runner_<harness> keys when paperclip_runner is installed", () => {
    setAdapterDisabled.mockReset();
    const prev = installedAdapters.list;
    installedAdapters.list = [...prev, { type: "paperclip_runner" }];
    try {
      const result = reconcileAdapterAvailability([
        { adapterType: "paperclip_runner", enabled: true },
        { adapterType: "paperclip_runner_codex", enabled: true },
        { adapterType: "paperclip_runner_claude", enabled: true },
        { adapterType: "paperclip_runner_antigravity", enabled: true },
      ]);
      expect(result.enabled).toEqual(["paperclip_runner"]);
      expect(result.disabled.sort()).toEqual(["claude_local", "opencode_local", "pi_local"]);

      // Unknown non-runner adapters still fail startup validation.
      expect(() =>
        reconcileAdapterAvailability([
          { adapterType: "paperclip_runner_codex", enabled: true },
          { adapterType: "ghost_adapter", enabled: true },
        ]),
      ).toThrow(/no installed adapter: ghost_adapter/);
    } finally {
      installedAdapters.list = prev;
    }
  });

  it("rejects paperclip_runner_<harness> keys when paperclip_runner itself is not installed", () => {
    setAdapterDisabled.mockReset();
    expect(() =>
      reconcileAdapterAvailability([
        { adapterType: "paperclip_runner_codex", enabled: true },
      ]),
    ).toThrow(/no installed adapter: paperclip_runner_codex/);
  });
});

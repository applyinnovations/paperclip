import { describe, expect, it, vi } from "vitest";
import {
  missingInstructionsBundleBinding,
  restoreInstructionsBundleBinding,
} from "../services/import-instructions-binding.js";

const managedBinding = {
  instructionsBundleMode: "managed",
  instructionsRootPath: "/data/companies/company-1/agents/agent-1/instructions",
  instructionsEntryFile: "AGENTS.md",
  instructionsFilePath: "/data/companies/company-1/agents/agent-1/instructions/AGENTS.md",
};

function fakeAgents() {
  return {
    update: vi.fn(async (id: string, patch: { adapterConfig: Record<string, unknown> }) => ({
      id,
      adapterConfig: patch.adapterConfig,
    })),
  };
}

describe("missingInstructionsBundleBinding", () => {
  it("returns the previous binding when the imported config has none", () => {
    expect(missingInstructionsBundleBinding(
      { model: "imported" },
      { model: "previous", ...managedBinding, agentsMdPath: "/legacy/AGENTS.md" },
    )).toEqual({ ...managedBinding, agentsMdPath: "/legacy/AGENTS.md" });
  });

  it("leaves a binding set by the import or a materialization alone", () => {
    expect(missingInstructionsBundleBinding(
      { instructionsFilePath: "/new/AGENTS.md" },
      managedBinding,
    )).toBeNull();
  });

  it("has nothing to restore without a previous binding", () => {
    expect(missingInstructionsBundleBinding({}, { model: "previous" })).toBeNull();
    expect(missingInstructionsBundleBinding({}, undefined)).toBeNull();
    expect(missingInstructionsBundleBinding({}, null)).toBeNull();
  });
});

describe("restoreInstructionsBundleBinding", () => {
  // APP-1688: a replace import wrote the package's adapterConfig (no bundle
  // keys), then materialization was refused, leaving the agent with no
  // instructions. The restore puts the previous binding back on top of the
  // imported config.
  it("writes the previous binding back onto the imported config", async () => {
    const agents = fakeAgents();
    const imported = { id: "agent-1", adapterConfig: { model: "imported", env: { A: "1" } } };

    const result = await restoreInstructionsBundleBinding(agents, imported, { model: "previous", ...managedBinding });

    expect(agents.update).toHaveBeenCalledTimes(1);
    expect(agents.update).toHaveBeenCalledWith("agent-1", {
      adapterConfig: { model: "imported", env: { A: "1" }, ...managedBinding },
    });
    expect(result.adapterConfig).toEqual({ model: "imported", env: { A: "1" }, ...managedBinding });
  });

  it("does not write when there is nothing to restore", async () => {
    const agents = fakeAgents();
    const bound = { id: "agent-1", adapterConfig: { instructionsFilePath: "/new/AGENTS.md" } };

    expect(await restoreInstructionsBundleBinding(agents, bound, managedBinding)).toBe(bound);
    expect(await restoreInstructionsBundleBinding(agents, { id: "agent-2", adapterConfig: {} }, {})).toEqual({ id: "agent-2", adapterConfig: {} });
    expect(agents.update).not.toHaveBeenCalled();
  });

  it("keeps the agent it was given when the update finds no agent", async () => {
    const agents = { update: vi.fn(async () => null) };
    const imported = { id: "agent-1", adapterConfig: {} };

    expect(await restoreInstructionsBundleBinding(agents, imported, managedBinding)).toBe(imported);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  missingInstructionsBundleBinding,
  restoreInstructionsBundleBinding,
} from "../services/import-instructions-binding.js";

// Services companyPortabilityService builds on, mocked for the import-level
// regression below. The direct helper tests don't use them.
const agentStore = new Map<string, Record<string, unknown>>();

const agentSvc = {
  list: vi.fn(async () => [...agentStore.values()]),
  getById: vi.fn(async (id: string) => agentStore.get(id) ?? null),
  create: vi.fn(),
  update: vi.fn(async (id: string, patch: Record<string, unknown>) => {
    const current = agentStore.get(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    agentStore.set(id, next);
    return next;
  }),
  updatePermissions: vi.fn(),
};

const companySvc = {
  getById: vi.fn(async () => ({
    id: "company-1",
    name: "Paperclip",
    description: null,
    issuePrefix: "PAP",
    logoAssetId: null,
    logoUrl: null,
    requireBoardApprovalForNewAgents: false,
  })),
  list: vi.fn(async () => []),
  create: vi.fn(),
  update: vi.fn(),
};

const accessSvc = {
  ensureMembership: vi.fn(),
  ensureRoleDefaultGrants: vi.fn(),
  listActiveUserMemberships: vi.fn(async () => []),
  copyActiveUserMemberships: vi.fn(async () => []),
  setPrincipalPermission: vi.fn(async () => undefined),
};

const projectSvc = {
  list: vi.fn(async () => []),
  create: vi.fn(),
  update: vi.fn(),
  createWorkspace: vi.fn(async () => null),
  listWorkspaces: vi.fn(async () => []),
  updateWorkspace: vi.fn(),
};

const issueSvc = {
  list: vi.fn(async () => []),
  listComments: vi.fn(async () => []),
  getById: vi.fn(async () => null),
  getByIdentifier: vi.fn(async () => null),
  create: vi.fn(),
  addComment: vi.fn(),
  listLabels: vi.fn(async () => []),
  createLabel: vi.fn(),
  getRelationSummaries: vi.fn(async () => ({ blockedBy: [], blocks: [] })),
  listAttachments: vi.fn(async () => []),
  createAttachment: vi.fn(),
  importIssues: vi.fn(),
  archiveImportedInbox: vi.fn(),
  addImportedComments: vi.fn(),
  addImportedAttachments: vi.fn(),
};

const companySkillSvc = {
  list: vi.fn(async () => []),
  listFull: vi.fn(async () => []),
  readFile: vi.fn(),
  importPackageFiles: vi.fn(async () => []),
};

const secretSvc = {
  create: vi.fn(async () => ({ id: "secret-created" })),
  remove: vi.fn(async () => true),
  normalizeAdapterConfigForPersistence: vi.fn(async (_companyId: string, config: Record<string, unknown>) => config),
  normalizeEnvBindingsForPersistence: vi.fn(async (_companyId: string, env: Record<string, unknown>) => env),
  syncEnvBindingsForTarget: vi.fn(async () => []),
  resolveAdapterConfigForRuntime: vi.fn(async (_companyId: string, config: Record<string, unknown>) => ({ config, secretKeys: new Set<string>() })),
};

const agentInstructionsSvc = {
  exportFiles: vi.fn(async () => ({ files: { "AGENTS.md": "You are ClaudeCoder." }, entryFile: "AGENTS.md", warnings: [] })),
  materializeManagedBundle: vi.fn(),
};

vi.mock("../services/companies.js", () => ({ companyService: () => companySvc }));
vi.mock("../services/agents.js", () => ({ agentService: () => agentSvc }));
vi.mock("../services/agent-lifecycle.js", () => ({
  createAgentLifecycle: () => ({ requestHire: (...args: unknown[]) => agentSvc.create(...args), pauseAgent: vi.fn() }),
}));
vi.mock("../services/access.js", () => ({ accessService: () => accessSvc }));
vi.mock("../services/projects.js", () => ({ projectService: () => projectSvc }));
vi.mock("../services/issues.js", () => ({ issueService: () => issueSvc }));
vi.mock("../services/documents.js", () => ({
  documentService: () => ({ listIssueDocuments: vi.fn(async () => []), upsertIssueDocument: vi.fn(), createIssueDocumentsForImport: vi.fn() }),
  extractLegacyPlanBody: () => null,
  mapIssueDocumentRow: (row: unknown) => row,
  issueDocumentSelect: {},
}));
vi.mock("../services/work-products.js", () => ({
  workProductService: () => ({ listForIssue: vi.fn(async () => []), createForIssue: vi.fn(), createManyForImport: vi.fn() }),
  toIssueWorkProduct: (row: unknown) => row,
}));
vi.mock("../services/routines.js", () => ({
  routineService: () => ({ list: vi.fn(async () => []), getDetail: vi.fn(async () => null), create: vi.fn(), createTrigger: vi.fn() }),
}));
vi.mock("../services/company-skills.js", () => ({ companySkillService: () => companySkillSvc }));
vi.mock("../services/assets.js", () => ({
  assetService: () => ({ getById: vi.fn(async () => null), create: vi.fn(async () => ({ id: "asset-created" })) }),
}));
vi.mock("../services/secrets.js", () => ({ secretService: () => secretSvc }));
vi.mock("../services/agent-instructions.js", () => ({
  agentInstructionsService: () => agentInstructionsSvc,
  agentInstructionsBundleMode: (agent: { adapterConfig?: unknown }) => {
    const config = agent.adapterConfig as Record<string, unknown> | undefined;
    return config?.instructionsBundleMode === "external" ? "external" : "managed";
  },
}));
vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({
    get: vi.fn(async () => ({ general: {}, experimental: {}, defaultEnvironmentId: null })),
    getExperimental: vi.fn(async () => ({ enableNativeRunner: false })),
  }),
}));
vi.mock("../services/managed-agent-profiles.js", () => ({
  managedAgentProfileService: () => ({ requireQualified: vi.fn() }),
}));
vi.mock("../services/remote-agent-profiles.js", () => ({
  remoteAgentProfileService: () => ({ requireQualified: vi.fn() }),
}));
vi.mock("../routes/org-chart-svg.js", () => ({
  renderOrgChartPng: vi.fn(async () => Buffer.from("png")),
}));

const { companyPortabilityService } = await import("../services/company-portability.js");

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

describe("replace import of an agent whose bundle cannot be materialized", () => {
  const sourceAgent = {
    id: "agent-1",
    companyId: "company-1",
    name: "ClaudeCoder",
    status: "idle",
    role: "engineer",
    title: "Software Engineer",
    icon: "code",
    reportsTo: null,
    capabilities: "Writes code",
    adapterType: "claude_local",
    adapterConfig: { model: "claude-imported" },
    runtimeConfig: {},
    budgetMonthlyCents: 0,
    permissions: { canCreateAgents: false },
    metadata: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    agentStore.clear();
    agentStore.set("agent-1", structuredClone(sourceAgent));
  });

  // APP-1688: the import's first update writes the package's adapterConfig,
  // which has no bundle keys. When materialization is refused, the agent must
  // end up with its previous binding plus the imported settings, not with no
  // instructions at all.
  it("persists the previous instruction binding with the imported settings", async () => {
    const portability = companyPortabilityService({} as any);
    const exported = await portability.exportBundle("company-1", {
      include: { company: true, agents: true, projects: false, issues: false },
    });

    // The live agent has since diverged: a managed bundle and a different model.
    agentStore.set("agent-1", {
      ...structuredClone(sourceAgent),
      adapterConfig: { model: "claude-previous", ...managedBinding },
    });
    agentInstructionsSvc.materializeManagedBundle.mockRejectedValueOnce(
      new Error("Existing entry content must be saved through the canonical revision API before replacing a bundle"),
    );

    const result = await portability.importBundle({
      source: { type: "inline", rootPath: exported.rootPath, files: exported.files },
      include: { company: false, agents: true, projects: false, issues: false },
      target: { mode: "existing_company", companyId: "company-1" },
      agents: ["claudecoder"],
      collisionStrategy: "replace",
    }, "user-1");

    expect(agentInstructionsSvc.materializeManagedBundle).toHaveBeenCalledTimes(1);
    expect(result.warnings.join("\n")).toContain("Failed to materialize instructions bundle for claudecoder");
    expect(result.agents).toEqual(expect.arrayContaining([
      expect.objectContaining({ slug: "claudecoder", id: "agent-1", action: "updated" }),
    ]));
    const persisted = agentStore.get("agent-1")?.adapterConfig as Record<string, unknown>;
    expect(persisted).toMatchObject({ ...managedBinding, model: "claude-imported" });
  });
});

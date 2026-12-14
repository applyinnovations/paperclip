import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agents, companies, createDb, environments, heartbeatRuns, issues, projects, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, type Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { environmentService } from "../environments.js";
import { executionWorkspaceService } from "../execution-workspaces.js";
import { instanceSettingsService } from "../instance-settings.js";
import { selectHeartbeatEnvironment, type HeartbeatEnvironmentSelectionInput } from "./environment-selection.js";

// Fork-owned: forced Kubernetes execution keeps an agent's environment when its
// sandbox provider is on the `allowedSandboxProviders` list.
const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("heartbeat environment selection with allowed sandbox providers", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "heartbeat-environment-allowlist-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "environment-allowlist");
    await mkdir(resolvePaperclipInstanceRoot(), { recursive: true });
    database = await startEmbeddedPostgresTestDatabase("heartbeat-environment-allowlist-");
    db = createDb(database.connectionString);
    await db.execute(sql`set client_min_messages = warning`);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
    vi.unstubAllEnvs();
    if (home) await rm(home, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await db.execute(sql`truncate table companies restart identity cascade`);
  });

  async function fixture() {
    const [company] = await db.insert(companies).values({ name: "Environment selection", issuePrefix: "ENV" }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Selecting agent", status: "running", adapterType: "process" }).returning();
    const [project] = await db.insert(projects).values({ companyId: company.id, name: "Project" }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, projectId: project.id, title: "Select this environment", assigneeAgentId: agent.id }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, issueId: issue.id, scopeKind: "issue", status: "running", runtimeMode: "legacy" }).returning();
    const input: HeartbeatEnvironmentSelectionInput = {
      run, agent,
      task: { issueRef: issue, issueContext: issue, issueId: issue.id, executionProjectId: project.id, workspaceProjectContext: { hasWorkspace: false }, boundSourceWorkspace: null, hasSelectedWorkspaceSource: false, taskWorkspaceIntent: null, responsibleUserId: null, context: { issueId: issue.id } },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        requestedExecutionWorkspaceMode: "shared_workspace", isolatedWorkspacesEnabled: true,
        projectExecutionWorkspacePolicy: null, issueExecutionWorkspaceSettings: null,
      },
      config: { config: {}, sourceWorkspaceConfig: {}, issueAssigneeOverrides: null },
      services: { environmentsSvc: environmentService(db), executionWorkspacesSvc: executionWorkspaceService(db), instanceSettings: instanceSettingsService(db), findSharedWorkspaceHolder: vi.fn(async () => null), findExecutionWorkspaceHolder: vi.fn(async () => null) },
    };
    return { input };
  }

  it("keeps an agent's environment on a sandbox provider the forced Kubernetes policy also allows", async () => {
    const { input } = await fixture();
    await instanceSettingsService(db).updateGeneral({ executionMode: "kubernetes", allowedSandboxProviders: ["mac-lanes"] });
    try {
      const [kubernetes] = await db.insert(environments).values({ name: "Kubernetes", driver: "sandbox", status: "active", config: { provider: "kubernetes" }, metadata: { managedKubernetesSandbox: true } }).returning();
      const [macLanes] = await db.insert(environments).values({ name: "mac-lanes", driver: "sandbox", status: "active", config: { provider: "mac-lanes" } }).returning();
      const [unlisted] = await db.insert(environments).values({ name: "Other sandbox", driver: "sandbox", status: "active", config: { provider: "fake" } }).returning();

      input.agent.defaultEnvironmentId = macLanes.id;
      expect((await selectHeartbeatEnvironment(db, input)).selectedEnvironmentForConfig?.id).toBe(macLanes.id);

      input.agent.defaultEnvironmentId = unlisted.id;
      expect((await selectHeartbeatEnvironment(db, input)).selectedEnvironmentForConfig?.id).toBe(kubernetes.id);

      input.agent.defaultEnvironmentId = null;
      expect((await selectHeartbeatEnvironment(db, input)).selectedEnvironmentForConfig?.id).toBe(kubernetes.id);
    } finally {
      await instanceSettingsService(db).updateGeneral({ executionMode: "any", allowedSandboxProviders: [] });
    }
  });
});

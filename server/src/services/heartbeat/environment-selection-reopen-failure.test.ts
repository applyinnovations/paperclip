import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agents, companies, createDb, heartbeatRuns, issues, projects, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, type Db } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeTestDatabase, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { environmentService } from "../environments.js";
import { executionWorkspaceService } from "../execution-workspaces.js";
import { instanceSettingsService } from "../instance-settings.js";
import { ExecutionWorkspaceReopenFailure } from "../workspace-reopen-failure.js";
import { selectHeartbeatEnvironment, type HeartbeatEnvironmentSelectionInput } from "./environment-selection.js";

// Fork-owned (APP-3308): when reopening the issue's closed workspace fails, the
// run's setup error names the reopen step and kind. Upstream pruned
// environment-selection.test.ts (#22831), so this case lives here.
const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("heartbeat environment selection reopen failure", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "heartbeat-environment-reopen-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "environment-reopen");
    await mkdir(resolvePaperclipInstanceRoot(), { recursive: true });
    database = await startEmbeddedPostgresTestDatabase("heartbeat-environment-reopen-");
    db = createDb(database.connectionString);
    await db.execute(sql`set client_min_messages = warning`);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await closeTestDatabase(db, database);
    vi.unstubAllEnvs();
    if (home) await rm(home, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await db.execute(sql`truncate table companies restart identity cascade`);
  });

  async function closedWorkspaceFixture() {
    const [company] = await db.insert(companies).values({ name: "Environment reopen", issuePrefix: "ENV" }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Selecting agent", status: "running", adapterType: "process" }).returning();
    const [project] = await db.insert(projects).values({ companyId: company.id, name: "Project" }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, projectId: project.id, title: "Reopen this workspace", assigneeAgentId: agent.id }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, issueId: issue.id, scopeKind: "issue", status: "running", runtimeMode: "legacy" }).returning();
    const svc = executionWorkspaceService(db);
    const saved = await svc.create({ companyId: company.id, projectId: project.id, sourceIssueId: issue.id, name: "Saved workspace",
      mode: "isolated_workspace", strategyType: "git_worktree", cwd: home, providerRef: home });
    if (!saved) throw new Error("Workspace fixture was not created");
    await svc.update(saved.id, { status: "archived", cleanupReason: "issue_terminal", closedAt: new Date("2020-01-01T00:00:00Z") });
    await db.update(issues).set({ executionWorkspaceId: saved.id, executionWorkspacePreference: "reuse_existing" }).where(eq(issues.id, issue.id));
    const issueRef = { ...issue, executionWorkspaceId: saved.id, executionWorkspacePreference: "reuse_existing" as const };
    const input: HeartbeatEnvironmentSelectionInput = {
      run, agent,
      task: { issueRef, issueContext: issueRef, issueId: issue.id, executionProjectId: project.id, workspaceProjectContext: { hasWorkspace: false }, boundSourceWorkspace: null, hasSelectedWorkspaceSource: false, taskWorkspaceIntent: null, responsibleUserId: null, context: { issueId: issue.id } },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        requestedExecutionWorkspaceMode: "shared_workspace", isolatedWorkspacesEnabled: true,
        projectExecutionWorkspacePolicy: null, issueExecutionWorkspaceSettings: null,
      },
      config: { config: {}, sourceWorkspaceConfig: {}, issueAssigneeOverrides: null },
      services: { environmentsSvc: environmentService(db), executionWorkspacesSvc: svc, instanceSettings: instanceSettingsService(db), findSharedWorkspaceHolder: vi.fn(async () => null), findExecutionWorkspaceHolder: vi.fn(async () => null) },
    };
    return { input, svc };
  }

  it("reports the failed reopen step when the run pins the saved workspace", async () => {
    const { input, svc } = await closedWorkspaceFixture();
    input.task.freshWorkspace = {
      mode: "reuse_issue_workspace", retryIntentId: randomUUID(), sourceRunId: randomUUID(),
      workspaceId: input.task.issueRef!.executionWorkspaceId!, cwd: home,
    };
    const reopen = vi.spyOn(svc, "reopenClosedIsolatedExecutionWorkspaceForIssue").mockResolvedValue({ ok: false, code: "rebuild_failed",
      message: "Failed to rebuild the execution workspace", diagnostic: { step: "workspace_rebuild", kind: "unknown" } });
    const error = await selectHeartbeatEnvironment(db, input).then(() => null, (caught: unknown) => caught);
    expect(reopen).toHaveBeenCalledOnce();
    expect(error).toBeInstanceOf(ExecutionWorkspaceReopenFailure);
    expect(error).toMatchObject({
      message: "Failed to rebuild the execution workspace (step: workspace_rebuild, kind: unknown)",
      diagnostic: { step: "workspace_rebuild", kind: "unknown" },
    });
  });
});

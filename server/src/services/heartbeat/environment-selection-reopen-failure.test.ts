import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agents, companies, createDb, heartbeatRuns, issues, projects, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, type Db } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeTestDatabase, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { parseNativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import { environmentService } from "../environments.js";
import { executionWorkspaceService } from "../execution-workspaces.js";
import { instanceSettingsService } from "../instance-settings.js";
import { ExecutionWorkspaceReopenFailure } from "../workspace-reopen-failure.js";
import { withWorkspaceSourceLocks } from "../workspace-source-lock.js";
import { selectHeartbeatEnvironment, type HeartbeatEnvironmentSelectionInput } from "./environment-selection.js";

// Fork-owned (APP-3308, APP-3029, APP-6666): verifies when reopen failures
// throw ExecutionWorkspaceReopenFailure with step/kind diagnostics vs. fall
// back to a fresh workspace on an issue-owned reuse_existing binding. Upstream
// pruned environment-selection.test.ts (#22831), so these cases live here.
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

  async function closedWorkspaceFixture(options?: {
    executionWorkspacePreference?: string | null;
  }) {
    const preference = options?.executionWorkspacePreference === undefined ? "reuse_existing" : options.executionWorkspacePreference;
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
    await db.update(issues).set({ executionWorkspaceId: saved.id, executionWorkspacePreference: preference }).where(eq(issues.id, issue.id));
    const issueRef = { ...issue, executionWorkspaceId: saved.id, executionWorkspacePreference: preference };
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
    return { company, agent, issue, run, saved, input, svc };
  }

  it("reports the failed reopen step and kind when a retained Retry workspace pins the binding", async () => {
    const { saved, input, svc } = await closedWorkspaceFixture();
    input.task.freshWorkspace = {
      mode: "reuse_issue_workspace", retryIntentId: randomUUID(), sourceRunId: randomUUID(),
      workspaceId: saved.id, cwd: home,
    };
    const reopen = vi.spyOn(svc, "reopenClosedIsolatedExecutionWorkspaceForIssue").mockResolvedValue({
      ok: false,
      code: "rebuild_failed",
      message: "Failed to rebuild the execution workspace",
      diagnostic: { step: "workspace_rebuild", kind: "filesystem" },
    });
    const error = await selectHeartbeatEnvironment(db, input).then(() => null, (caught: unknown) => caught);
    expect(reopen).toHaveBeenCalledOnce();
    expect(error).toBeInstanceOf(ExecutionWorkspaceReopenFailure);
    expect(error).toMatchObject({
      message: "Failed to rebuild the execution workspace (step: workspace_rebuild, kind: filesystem)",
      diagnostic: { step: "workspace_rebuild", kind: "filesystem" },
    });
  });

  it("reports the failed reopen step and kind when persisted native execution input pins the binding", async () => {
    const { company, agent, issue, run, saved, input, svc } = await closedWorkspaceFixture();
    const nativeExecutionInput = parseNativeExecutionInput({
      schema: "paperclip.native-execution-input.v1",
      provider: { kind: "codex", model: null },
      binding: {
        companyId: company.id,
        agentId: agent.id,
        issueId: issue.id,
        runId: run.id,
        executionWorkspaceId: saved.id,
      },
      task: {
        identifier: "ENV-1",
        title: issue.title,
        description: null,
        prompt: issue.title,
        workMode: "standard",
      },
      workspace: { cwd: home, repoUrl: null, repoRef: null, branchName: null },
      session: {
        normalizedSessionId: randomUUID(),
        driverKind: "codex_app_server",
        protocolVersion: 1,
        lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
      },
      completionContract: {
        id: "contract",
        sha256: "sha",
        schemaVersion: "paperclip.completion-contract.v1",
        contract: {
          revision: "1",
          objective: issue.title,
          criteria: [{ id: "done", requirement: "Complete task" }],
        },
      },
      interactionResponses: [],
      credentialBindings: [],
    });
    const runnerProfileJson = { nativeExecutionInput };
    await db.update(heartbeatRuns)
      .set({ runtimeMode: "native", runnerProfileJson })
      .where(eq(heartbeatRuns.id, run.id));
    input.run = { ...run, runtimeMode: "native", runnerProfileJson };

    const reopen = vi.spyOn(svc, "reopenClosedIsolatedExecutionWorkspaceForIssue").mockResolvedValue({
      ok: false,
      code: "rebuild_failed",
      message: "Failed to rebuild the execution workspace",
      diagnostic: { step: "workspace_rebuild", kind: "filesystem" },
    });
    const error = await selectHeartbeatEnvironment(db, input).then(() => null, (caught: unknown) => caught);
    expect(reopen).toHaveBeenCalledOnce();
    expect(error).toBeInstanceOf(ExecutionWorkspaceReopenFailure);
    expect(error).toMatchObject({
      message: "Failed to rebuild the execution workspace (step: workspace_rebuild, kind: filesystem)",
      diagnostic: { step: "workspace_rebuild", kind: "filesystem" },
    });
  });

  it("reports the failed reopen step and kind when the issue preference is not reuse_existing", async () => {
    const { input, svc } = await closedWorkspaceFixture({ executionWorkspacePreference: "isolated_workspace" });
    const reopen = vi.spyOn(svc, "reopenClosedIsolatedExecutionWorkspaceForIssue").mockResolvedValue({
      ok: false,
      code: "rebuild_failed",
      message: "Failed to rebuild the execution workspace",
      diagnostic: { step: "workspace_rebuild", kind: "filesystem" },
    });
    const error = await selectHeartbeatEnvironment(db, input).then(() => null, (caught: unknown) => caught);
    expect(reopen).toHaveBeenCalledOnce();
    expect(error).toBeInstanceOf(ExecutionWorkspaceReopenFailure);
    expect(error).toMatchObject({
      message: "Failed to rebuild the execution workspace (step: workspace_rebuild, kind: filesystem)",
      diagnostic: { step: "workspace_rebuild", kind: "filesystem" },
    });
  });

  it("throws ExecutionWorkspaceReopenFailure on not_reopenable even for a reuse_existing issue", async () => {
    const { input, svc } = await closedWorkspaceFixture();
    const reopen = vi.spyOn(svc, "reopenClosedIsolatedExecutionWorkspaceForIssue").mockResolvedValue({
      ok: false,
      code: "not_reopenable",
      message: "Execution workspace is not reopenable",
    });
    const error = await selectHeartbeatEnvironment(db, input).then(() => null, (caught: unknown) => caught);
    expect(reopen).toHaveBeenCalledOnce();
    expect(error).toBeInstanceOf(ExecutionWorkspaceReopenFailure);
    expect(error).toMatchObject({
      message: "Execution workspace is not reopenable",
      diagnostic: null,
    });
  });

  it("falls back to a fresh workspace on a reuse_existing issue when reopen fails with a filesystem rebuild diagnostic", async () => {
    const { saved, input, svc } = await closedWorkspaceFixture();
    const reopen = vi.spyOn(svc, "reopenClosedIsolatedExecutionWorkspaceForIssue").mockResolvedValue({
      ok: false,
      code: "rebuild_failed",
      message: "Failed to rebuild the execution workspace",
      diagnostic: { step: "workspace_rebuild", kind: "filesystem" },
    });
    const selection = await selectHeartbeatEnvironment(db, input);
    expect(reopen).toHaveBeenCalledOnce();
    expect(selection.inheritedWorkspaceFallback).toEqual({
      previousExecutionWorkspaceId: saved.id,
      previousStatus: "unrestorable",
      restorationFailure: "Failed to rebuild the execution workspace",
    });
    expect(selection.requestedShouldReuseExisting).toBe(false);
    expect(selection.existingExecutionWorkspace).toBeNull();
    expect(selection.reusableExistingExecutionWorkspace).toBeNull();
  });

  it("does not fail with workspace_source_company_mismatch when called inside another company's source lock scope", async () => {
    const { input } = await closedWorkspaceFixture();
    // Run selectHeartbeatEnvironment (which calls real reopenClosedIsolatedExecutionWorkspaceForIssue)
    // while an outer workspace source lock for a DIFFERENT company is active on the async chain.
    const selection = await withWorkspaceSourceLocks(
      db,
      { companyId: randomUUID(), issueIds: [randomUUID()] },
      () => selectHeartbeatEnvironment(db, input),
    );
    // Reopen must execute in its own source scope (falling back cleanly on rebuild_failed
    // rather than throwing workspace_source_company_mismatch from workspace-source-lock.ts).
    expect(selection.inheritedWorkspaceFallback?.previousStatus).toBe("unrestorable");
  });
});

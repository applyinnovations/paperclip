import { randomUUID } from "node:crypto";
import { Registry } from "@prometheus-io/client";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issueRelations,
  issues,
  projects,
  type Db,
} from "@paperclipai/db";
import { attentionService } from "../services/attention.js";
import { issueService } from "../services/issues.js";
import { recoveryService } from "../services/recovery/service.js";
import { STRANDED_RUNTIME_RECOVERY_WAKE_POLICY_TYPE } from "../services/recovery/stranded-runtime-routing.js";
import {
  readTransientWorkspaceSourceFailure,
  recordRecoveryGroupCyclePrevented,
  recordWorkspaceSourceAutoResumed,
  registerWorkspaceSourceRecoveryMetrics,
  resetWorkspaceSourceRecoveryCounts,
  WORKSPACE_SOURCE_RECOVERY_WAIT_POLICY,
  WORKSPACE_SOURCE_RECOVERY_WAIT_WAKE_POLICY_TYPE,
  workspaceSourceRecoveryCounts,
} from "../services/recovery/workspace-source-transient.js";
import {
  continueTasksAfterWorkspaceSourceRecovered,
  WORKSPACE_SOURCE_RESUME_OUTCOME,
} from "../services/recovery/workspace-source-resume.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

function validationResult(errors: string[], extra: Record<string, unknown> = {}) {
  return {
    executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    workspaceValidation: {
      reason: "git_worktree_base_materialization_failed",
      materializationFailures: errors.map((error) => ({ projectWorkspaceId: randomUUID(), repoUrl: null, error })),
    },
    ...extra,
  };
}

describe("readTransientWorkspaceSourceFailure", () => {
  it("classifies held, quarantined and reentrant sources and full disks as transient", () => {
    expect(readTransientWorkspaceSourceFailure(validationResult(["workspace_source_quarantined"])))
      .toMatchObject({ kind: "source_unavailable", reasons: ["workspace_source_quarantined"] });
    expect(readTransientWorkspaceSourceFailure(validationResult(["workspace_source_reentrant", "workspace_source_busy"])))
      .toMatchObject({ kind: "source_unavailable", reasons: ["workspace_source_reentrant", "workspace_source_busy"] });
    expect(readTransientWorkspaceSourceFailure(validationResult(["ENOSPC: no space left on device, write"])))
      .toMatchObject({ kind: "disk_full", reasons: ["ENOSPC"] });
  });

  it("keeps any real access or configuration failure out of the transient lane", () => {
    expect(readTransientWorkspaceSourceFailure(validationResult(["workspace_source_quarantined", "fatal: repository not found"])))
      .toBeNull();
    expect(readTransientWorkspaceSourceFailure(validationResult(["workspace_source_busy"], { connectionFailure: { provider: "git" } })))
      .toBeNull();
    expect(readTransientWorkspaceSourceFailure({ workspaceValidation: { reason: "configured_workspace_unavailable", materializationFailures: [] } }))
      .toBeNull();
    expect(readTransientWorkspaceSourceFailure(null)).toBeNull();
  });
});

describe("workspace source recovery metrics", () => {
  afterEach(() => resetWorkspaceSourceRecoveryCounts());

  it("exports auto-resume and cycle-prevention counters with closed labels only", async () => {
    recordWorkspaceSourceAutoResumed("probe");
    recordWorkspaceSourceAutoResumed("source_recovered");
    recordWorkspaceSourceAutoResumed("source_recovered");
    recordRecoveryGroupCyclePrevented("runtime_setup");
    const registry = new Registry();
    registerWorkspaceSourceRecoveryMetrics(registry);
    const text = await registry.metrics();
    expect(text).toContain('paperclip_recovery_source_quarantine_auto_resumed_total{trigger="probe"} 1');
    expect(text).toContain('paperclip_recovery_source_quarantine_auto_resumed_total{trigger="source_recovered"} 2');
    expect(text).toContain('paperclip_recovery_group_cycle_prevented_total{group="runtime_setup"} 1');
  });
});

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("transient workspace source recovery", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;

  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("workspace-source-transient-");
    db = createDb(external ?? temporary!.connectionString);
    db.$client.options.onnotice = () => {};
  }, 30_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    resetWorkspaceSourceRecoveryCounts();
    await db.execute(sql`truncate companies cascade`);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  async function seedCompany(opts: { withManager: boolean }) {
    const companyId = randomUUID();
    const prefix = `WS${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Source Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    const managerId = opts.withManager ? randomUUID() : null;
    const agent = (id: string, name: string, role: string, reportsTo: string | null) => ({
      id, companyId, name, role, title: name, status: "idle" as const, reportsTo,
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    if (managerId) await db.insert(agents).values(agent(managerId, "Engineering Manager", "cto", null));
    const engineerId = randomUUID();
    await db.insert(agents).values(agent(engineerId, "Builder", "engineer", managerId));
    const [project] = await db.insert(projects).values({ companyId, name: "paperclip" }).returning();
    return { companyId, prefix, managerId, engineerId, projectId: project!.id };
  }

  let issueNumber = 0;
  async function createIssue(f: { companyId: string; prefix: string; projectId: string }, assigneeAgentId: string, status = "in_progress") {
    issueNumber += 1;
    const [row] = await db.insert(issues).values({
      companyId: f.companyId, projectId: f.projectId, title: `Task ${issueNumber}`, status, priority: "medium",
      // No issue number: the service numbers the recovery issues it creates.
      assigneeAgentId, identifier: `${f.prefix}-T${issueNumber}`,
    }).returning();
    return row!;
  }

  async function insertRun(input: {
    companyId: string; agentId: string; issueId: string; status: string; errorCode?: string | null; error?: string | null;
    resultJson?: Record<string, unknown>; at?: Date;
  }) {
    const at = input.at ?? new Date();
    const [row] = await db.insert(heartbeatRuns).values({
      companyId: input.companyId, agentId: input.agentId, issueId: input.issueId, status: input.status,
      errorCode: input.errorCode ?? null, error: input.error ?? null, resultJson: input.resultJson ?? {},
      contextSnapshot: { issueId: input.issueId, taskId: input.issueId },
      createdAt: at, startedAt: at, finishedAt: input.status === "running" ? null : at,
    }).returning();
    return row!;
  }

  async function escalateWorkspaceFailure(
    recovery: ReturnType<typeof recoveryService>,
    f: { companyId: string; engineerId: string },
    issueId: string,
    errors: string[],
  ) {
    const run = await insertRun({
      companyId: f.companyId, agentId: f.engineerId, issueId, status: "failed", errorCode: "workspace_validation_failed",
      error: `Configured project workspace is unavailable: ${errors[0]}. Repair the configured path or repository access, then retry.`,
      resultJson: validationResult(errors),
    });
    await recovery.escalateStrandedAssignedIssue({
      issue: (await issueService(db).getById(issueId))!,
      previousStatus: "in_progress",
      latestRun: run,
      recoveryCause: "workspace_validation_failed",
    });
    return run;
  }

  async function actionFor(issueId: string) {
    const [row] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
    return row!;
  }

  async function boardRecoveryCards(companyId: string) {
    const attention = await attentionService(db).list(companyId, { userId: "board-user-1" });
    return attention.items.filter((item) => item.sourceKind === "recovery_action");
  }

  it.each(["workspace_source_quarantined", "workspace_source_reentrant"])(
    "routes %s to the runtime recovery lane with no board-owned workspace_validation hold",
    async (error) => {
      const f = await seedCompany({ withManager: true });
      const issue = await createIssue(f, f.engineerId);
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
      await escalateWorkspaceFailure(recoveryService(db, { enqueueWakeup }), f, issue.id, [error]);

      const action = await actionFor(issue.id);
      expect(action).toMatchObject({
        kind: "workspace_validation",
        cause: "workspace_validation_failed",
        ownerType: "agent",
        ownerAgentId: f.managerId,
        returnOwnerAgentId: f.engineerId,
        wakePolicy: expect.objectContaining({ type: STRANDED_RUNTIME_RECOVERY_WAKE_POLICY_TYPE, runtimeOutageGroup: "workspace_source" }),
        evidence: expect.objectContaining({ runtimeOutageGroup: "workspace_source", transientWorkspaceSourceError: error }),
      });
      expect(action.ownerType).not.toBe("board");
      const [recoveryIssue] = await db.select().from(issues).where(and(
        eq(issues.companyId, f.companyId), eq(issues.originKind, "stranded_issue_recovery")));
      expect(recoveryIssue).toMatchObject({ originId: "runtime_outage:workspace_source", assigneeAgentId: f.managerId });
      expect(await issueService(db).getById(issue.id)).toMatchObject({ status: "blocked", assigneeAgentId: f.engineerId });
      expect(await boardRecoveryCards(f.companyId)).toHaveLength(0);
    },
  );

  it("waits on the system lane, not the board, when no runtime recovery owner is reachable", async () => {
    const f = await seedCompany({ withManager: false });
    const issue = await createIssue(f, f.engineerId);
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
    await escalateWorkspaceFailure(recoveryService(db, { enqueueWakeup }), f, issue.id, ["workspace_source_quarantined"]);

    expect(await actionFor(issue.id)).toMatchObject({
      kind: "workspace_validation",
      ownerType: "system",
      ownerAgentId: null,
      evidence: expect.objectContaining({ routingPolicy: WORKSPACE_SOURCE_RECOVERY_WAIT_POLICY }),
      wakePolicy: expect.objectContaining({ type: WORKSPACE_SOURCE_RECOVERY_WAIT_WAKE_POLICY_TYPE, preservesSourceAssignee: true }),
    });
    expect(await boardRecoveryCards(f.companyId)).toHaveLength(0);
  });

  it("keeps a real repository access failure as a board-owned workspace_validation hold", async () => {
    const f = await seedCompany({ withManager: true });
    const issue = await createIssue(f, f.engineerId);
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
    await escalateWorkspaceFailure(recoveryService(db, { enqueueWakeup }), f, issue.id,
      ["fatal: could not read Username for 'https://github.com': terminal prompts disabled"]);
    expect(await actionFor(issue.id)).toMatchObject({ kind: "workspace_validation", ownerType: "board" });
  });

  it("refuses to group a task into a runtime recovery issue that it transitively blocks", async () => {
    const f = await seedCompany({ withManager: true });
    const first = await createIssue(f, f.engineerId);
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
    const recovery = recoveryService(db, { enqueueWakeup });
    const setupFailure = async (issueId: string) => {
      const run = await insertRun({ companyId: f.companyId, agentId: f.engineerId, issueId, status: "failed",
        errorCode: "setup_failed", error: "workspace prepare failed",
        resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
      await recovery.escalateStrandedAssignedIssue({
        issue: (await issueService(db).getById(issueId))!, previousStatus: "in_progress", latestRun: run,
      });
    };
    await setupFailure(first.id);
    const [recoveryIssue] = await db.select().from(issues).where(and(
      eq(issues.companyId, f.companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssue).toBeDefined();

    // The recovery issue waits on a chain that ends at the task about to fail:
    // recovery <- middle <- upstream <- blocker.
    const blocker = await createIssue(f, f.engineerId);
    const upstream = await createIssue(f, f.engineerId, "blocked");
    const middle = await createIssue(f, f.engineerId, "blocked");
    await db.insert(issueRelations).values([
      { companyId: f.companyId, issueId: blocker.id, relatedIssueId: upstream.id, type: "blocks" },
      { companyId: f.companyId, issueId: upstream.id, relatedIssueId: middle.id, type: "blocks" },
      { companyId: f.companyId, issueId: middle.id, relatedIssueId: recoveryIssue!.id, type: "blocks" },
    ]);
    await setupFailure(blocker.id);

    const blockerAction = await actionFor(blocker.id);
    expect(blockerAction.recoveryIssueId).toBeNull();
    expect(blockerAction.ownerType).toBe("board");
    const [after] = await db.select().from(issues).where(eq(issues.id, recoveryIssue!.id));
    expect(after!.description).not.toContain(blocker.id);
    expect(workspaceSourceRecoveryCounts().cyclesPrevented).toEqual({ runtime_setup: 1 });

    // An unrelated task still joins the same recovery issue.
    const unrelated = await createIssue(f, f.engineerId);
    await setupFailure(unrelated.id);
    expect((await actionFor(unrelated.id)).recoveryIssueId).toBe(recoveryIssue!.id);
  });

  describe("automatic resume", () => {
    it("continues held tasks once their grouped runtime recovery issue closes", async () => {
      const f = await seedCompany({ withManager: true });
      const held = [await createIssue(f, f.engineerId), await createIssue(f, f.engineerId)];
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
      const recovery = recoveryService(db, { enqueueWakeup });
      for (const issue of held) await escalateWorkspaceFailure(recovery, f, issue.id, ["workspace_source_quarantined"]);
      const recoveryIssueId = (await actionFor(held[0]!.id)).recoveryIssueId!;

      expect((await continueTasksAfterWorkspaceSourceRecovered(db, null, { companyId: f.companyId })).continued).toEqual([]);
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, recoveryIssueId));
      enqueueWakeup.mockClear();

      await recovery.reconcileActiveRecoveryActions({ companyId: f.companyId });

      for (const issue of held) {
        expect(await issueService(db).getById(issue.id)).toMatchObject({ status: "todo", assigneeAgentId: f.engineerId });
        expect(await actionFor(issue.id)).toMatchObject({
          status: "resolved", outcome: "restored", resolutionNote: WORKSPACE_SOURCE_RESUME_OUTCOME,
          evidence: expect.objectContaining({ workspaceSourceResume: expect.objectContaining({ trigger: "recovery_issue_closed", wake: "delivered" }) }),
        });
        expect(enqueueWakeup).toHaveBeenCalledWith(f.engineerId, expect.objectContaining({
          reason: "issue_recovery_action_restored", payload: expect.objectContaining({ issueId: issue.id }),
        }));
      }
      expect(workspaceSourceRecoveryCounts().autoResumed).toEqual({ recovery_issue_closed: 2 });
    });

    it("continues held tasks once another task in the project succeeds, in bounded batches", async () => {
      vi.stubEnv("PAPERCLIP_WORKSPACE_SOURCE_RESUME_BATCH", "2");
      try {
        const f = await seedCompany({ withManager: false });
        const held = [await createIssue(f, f.engineerId), await createIssue(f, f.engineerId), await createIssue(f, f.engineerId)];
        const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => ({ id: randomUUID() }) as never) });
        for (const issue of held) await escalateWorkspaceFailure(recovery, f, issue.id, ["workspace_source_busy"]);
        const healthy = await createIssue(f, f.engineerId, "done");
        await insertRun({ companyId: f.companyId, agentId: f.engineerId, issueId: healthy.id, status: "succeeded",
          at: new Date(Date.now() + 1_000) });

        const first = await continueTasksAfterWorkspaceSourceRecovered(db, null, { companyId: f.companyId });
        expect(first.continued).toHaveLength(2);
        expect(first.continued.every((entry) => entry.trigger === "source_recovered")).toBe(true);
        const second = await continueTasksAfterWorkspaceSourceRecovered(db, null, { companyId: f.companyId });
        expect(second.continued).toHaveLength(1);
        for (const issue of held) expect(await issueService(db).getById(issue.id)).toMatchObject({ status: "todo" });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("drains legacy board-owned quarantine holds with one probe per project after the quiet interval", async () => {
      const f = await seedCompany({ withManager: true });
      const held = [await createIssue(f, f.engineerId), await createIssue(f, f.engineerId)];
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => ({ id: randomUUID() }) as never) });
      for (const issue of held) await escalateWorkspaceFailure(recovery, f, issue.id, ["workspace_source_quarantined"]);
      // Rewrite them as the board-owned holds an earlier release created.
      await db.update(issueRecoveryActions).set({ ownerType: "board", ownerAgentId: null, recoveryIssueId: null,
        wakePolicy: { type: "board_escalation", reason: "workspace_validation_failed", preservesSourceAssignee: true } })
        .where(eq(issueRecoveryActions.companyId, f.companyId));

      expect((await continueTasksAfterWorkspaceSourceRecovered(db, null, { companyId: f.companyId })).continued).toEqual([]);
      const later = new Date(Date.now() + 31 * 60_000);
      const probe = await continueTasksAfterWorkspaceSourceRecovered(db, null, { companyId: f.companyId }, later);
      expect(probe.continued).toEqual([{ issueId: held[0]!.id, trigger: "probe" }]);
      expect(await issueService(db).getById(held[1]!.id)).toMatchObject({ status: "blocked" });
      expect(await actionFor(held[1]!.id)).toMatchObject({ status: "active", ownerType: "board" });
    });

    it("leaves a hold blocked while another blocker still forbids work", async () => {
      const f = await seedCompany({ withManager: true });
      const issue = await createIssue(f, f.engineerId);
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => ({ id: randomUUID() }) as never) });
      await escalateWorkspaceFailure(recovery, f, issue.id, ["workspace_source_quarantined"]);
      const blocker = await createIssue(f, f.engineerId, "todo");
      await db.insert(issueRelations).values({ companyId: f.companyId, issueId: blocker.id, relatedIssueId: issue.id, type: "blocks" });
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, (await actionFor(issue.id)).recoveryIssueId!));

      expect((await continueTasksAfterWorkspaceSourceRecovered(db, null, { companyId: f.companyId })).continued).toEqual([]);
      expect(await issueService(db).getById(issue.id)).toMatchObject({ status: "blocked" });
    });
  });
});

// APP-7420: parking an issue in backlog settles its routine recovery alert
// without waking anyone, and `sourceIssueStatus: "backlog"` resolves one in a
// single call. Reconciliation holds survive both paths.
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issueRelations,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { heartbeatService } from "../services/heartbeat.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { PARKED_ISSUE_RECOVERY_RESOLUTION_NOTE } from "../services/terminal-issue-recovery-settlement.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(`Skipping backlog recovery settlement tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`);
}

describeEmbeddedPostgres("backlog recovery settlement", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-backlog-recovery-settlement-");
    db = createDb(external ?? tempDb!.connectionString);
  }, 30_000);

  afterEach(async () => {
    await heartbeatService(db).drainActiveRunExecutions();
    await db.delete(issueRecoveryActions);
    await db.delete(activityLog);
    await db.delete(agentWakeupRequests);
    await db.delete(heartbeatRuns);
    await db.delete(issueRelations);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedParkable(status: string) {
    const companyId = randomUUID();
    const managerId = randomUUID();
    const coderId = randomUUID();
    const sourceIssueId = randomUUID();
    const prefix = `BK${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Backlog Co", issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values([
      { id: managerId, companyId, name: "CTO", role: "cto", status: "idle", adapterType: "codex_local",
        adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      { id: coderId, companyId, name: "Coder", role: "engineer", status: "idle", reportsTo: managerId,
        adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    ]);
    await db.insert(issues).values({ id: sourceIssueId, companyId, title: "Parked work", status, priority: "medium",
      assigneeAgentId: coderId, issueNumber: 1, identifier: `${prefix}-1` });
    return { companyId, managerId, coderId, sourceIssueId, prefix };
  }

  async function seedStrandedRecovery(
    fixture: { companyId: string; coderId: string; sourceIssueId: string },
    overrides: { cause?: string; evidence?: Record<string, unknown> } = {},
  ) {
    const cause = overrides.cause ?? "stranded_assigned_issue";
    return issueRecoveryActionService(db).upsertSourceScoped({
      companyId: fixture.companyId,
      sourceIssueId: fixture.sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "board",
      previousOwnerAgentId: fixture.coderId,
      returnOwnerAgentId: fixture.coderId,
      cause,
      fingerprint: `source_scoped_recovery:${fixture.sourceIssueId}:${cause}`,
      evidence: { latestRunStatus: "cancelled", latestRunErrorCode: "cancelled", ...overrides.evidence },
      nextAction: "Board operator: inspect the evidence, then retry, reassign, or resolve the task.",
      wakePolicy: { type: "board_escalation", reason: cause, preservesSourceAssignee: true },
    });
  }

  function createApp(actor: any = { type: "board", source: "local_implicit" }) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, {}));
    app.use(errorHandler);
    return app;
  }

  async function wakesFor(agentId: string) {
    return db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
  }

  async function actionRow(id: string) {
    return db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, id)).then((rows) => rows[0]);
  }

  describe("moving the issue to backlog", () => {
    it.each([
      ["blocked", "stranded_assigned_issue"],
      ["todo", "stranded_assigned_issue"],
      ["in_review", "execution_review_participant_recovery"],
      ["blocked", "execution_review_participant_recovery"],
    ])("settles an active %s %s recovery and wakes nobody", async (status, cause) => {
      const fixture = await seedParkable(status);
      const action = await seedStrandedRecovery(fixture, { cause });

      const res = await request(createApp()).patch(`/api/issues/${fixture.sourceIssueId}`).send({ status: "backlog" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.status).toBe("backlog");

      expect(await actionRow(action.id)).toMatchObject({
        status: "cancelled",
        outcome: "cancelled",
        resolutionNote: PARKED_ISSUE_RECOVERY_RESOLUTION_NOTE,
      });
      expect(await issueRecoveryActionService(db).getActiveForIssue(fixture.companyId, fixture.sourceIssueId)).toBeNull();
      const read = await request(createApp()).get(`/api/issues/${fixture.sourceIssueId}`).expect(200);
      expect(read.body.activeRecoveryAction).toBeNull();
      expect(await wakesFor(fixture.coderId)).toEqual([]);
      const resolvedActivity = await db.select().from(activityLog)
        .where(eq(activityLog.action, "issue.recovery_action_resolved"));
      expect(resolvedActivity).toEqual([expect.objectContaining({
        entityId: fixture.sourceIssueId,
        details: expect.objectContaining({ recoveryActionId: action.id, trigger: "issue_backlog_transition" }),
      })]);
    });

    it("keeps an active recovery whose own cause is a reconciliation hold", async () => {
      const fixture = await seedParkable("blocked");
      const action = await seedStrandedRecovery(fixture, { cause: "legacy_execution_requires_reconciliation" });

      await request(createApp()).patch(`/api/issues/${fixture.sourceIssueId}`).send({ status: "backlog" }).expect(200);

      expect(await actionRow(action.id)).toMatchObject({ status: "active", outcome: null, resolvedAt: null });
    });

    it("keeps a stranded recovery whose latest run requires reconciliation (APP-7 shape)", async () => {
      const fixture = await seedParkable("todo");
      const action = await seedStrandedRecovery(fixture, {
        evidence: { latestRunErrorCode: "execution_reconciliation_required" },
      });

      await request(createApp()).patch(`/api/issues/${fixture.sourceIssueId}`).send({ status: "backlog" }).expect(200);

      expect(await actionRow(action.id)).toMatchObject({ status: "active", outcome: null, resolvedAt: null });
    });

    it("keeps a stranded recovery while the source retains an unreconciled hold (APP-164 shape)", async () => {
      const fixture = await seedParkable("todo");
      const runId = randomUUID();
      await db.insert(issueRecoveryActions).values({
        companyId: fixture.companyId,
        sourceIssueId: fixture.sourceIssueId,
        kind: "active_run_watchdog",
        status: "resolved",
        ownerType: "board",
        returnOwnerAgentId: fixture.coderId,
        cause: "legacy_execution_requires_reconciliation",
        fingerprint: `legacy-execution:${runId}`,
        evidence: {
          runId,
          automaticRecovery: { runId, policy: "preserve_without_replay_v1", replay: "blocked", actionOutcome: "unknown" },
          originalFailureCode: "cancelled",
        },
        nextAction: "Automatic recovery stopped.",
        outcome: "blocked",
        resolvedAt: new Date(),
      });
      const action = await seedStrandedRecovery(fixture, { evidence: { latestRunId: runId } });

      await request(createApp()).patch(`/api/issues/${fixture.sourceIssueId}`).send({ status: "backlog" }).expect(200);

      expect(await actionRow(action.id)).toMatchObject({ status: "active", outcome: null, resolvedAt: null });
    });
  });

  describe("resolving a recovery into backlog", () => {
    it.each(["blocked", "false_positive", "cancelled"])(
      "accepts outcome %s without a first-class blocker and wakes nobody",
      async (outcome) => {
        const fixture = await seedParkable("todo");
        const action = await seedStrandedRecovery(fixture);

        const res = await request(createApp())
          .post(`/api/issues/${fixture.sourceIssueId}/recovery-actions/resolve`)
          .send({ actionId: action.id, outcome, sourceIssueStatus: "backlog", resolutionNote: "Parked during triage." });
        expect(res.status, JSON.stringify(res.body)).toBe(200);

        expect(res.body.issue).toMatchObject({ status: "backlog", activeRecoveryAction: null });
        expect(res.body.recoveryAction).toMatchObject({
          id: action.id,
          status: outcome === "cancelled" ? "cancelled" : "resolved",
          outcome,
          resolutionNote: "Parked during triage.",
        });
        const [source] = await db.select().from(issues).where(eq(issues.id, fixture.sourceIssueId));
        expect(source?.status).toBe("backlog");
        expect(await wakesFor(fixture.coderId)).toEqual([]);
      },
    );

    it("keeps first-class blockers when parking a blocked source", async () => {
      const fixture = await seedParkable("blocked");
      const blockerId = randomUUID();
      await db.insert(issues).values({ id: blockerId, companyId: fixture.companyId, title: "Upstream work",
        status: "todo", priority: "medium", issueNumber: 2, identifier: `${fixture.prefix}-2` });
      await db.insert(issueRelations).values({ companyId: fixture.companyId, issueId: blockerId,
        relatedIssueId: fixture.sourceIssueId, type: "blocks" });
      const action = await seedStrandedRecovery(fixture);

      await request(createApp())
        .post(`/api/issues/${fixture.sourceIssueId}/recovery-actions/resolve`)
        .send({ actionId: action.id, outcome: "blocked", sourceIssueStatus: "backlog" })
        .expect(200);

      const relations = await db.select().from(issueRelations)
        .where(eq(issueRelations.relatedIssueId, fixture.sourceIssueId));
      expect(relations).toEqual([expect.objectContaining({ issueId: blockerId, type: "blocks" })]);
      expect(await wakesFor(fixture.coderId)).toEqual([]);
    });

    it("refuses to park a recovery held for reconciliation", async () => {
      const fixture = await seedParkable("todo");
      const action = await seedStrandedRecovery(fixture, {
        evidence: { latestRunErrorCode: "execution_reconciliation_required" },
      });

      const res = await request(createApp())
        .post(`/api/issues/${fixture.sourceIssueId}/recovery-actions/resolve`)
        .send({ actionId: action.id, outcome: "cancelled", sourceIssueStatus: "backlog" });
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details).toMatchObject({ code: "recovery_backlog_resolution_retained" });

      expect(await actionRow(action.id)).toMatchObject({ status: "active", outcome: null });
      const [source] = await db.select().from(issues).where(eq(issues.id, fixture.sourceIssueId));
      expect(source?.status).toBe("todo");
    });

    it("still requires a first-class blocker to resolve into blocked", async () => {
      const fixture = await seedParkable("todo");
      const action = await seedStrandedRecovery(fixture);

      const res = await request(createApp())
        .post(`/api/issues/${fixture.sourceIssueId}/recovery-actions/resolve`)
        .send({ actionId: action.id, outcome: "blocked", sourceIssueStatus: "blocked" });
      expect(res.status, JSON.stringify(res.body)).toBe(422);
    });
  });
});

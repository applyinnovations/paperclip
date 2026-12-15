import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { beforeAll, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  chatActions,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { isTransientLockContention, postgresErrorCode } from "../services/transient-lock-contention.js";
import {
  boardActor,
  describeEmbeddedPostgres,
  type TestDb,
} from "./chat-channels/providers.js";
import { createChatChannelHarness } from "./chat-channels/harness.js";
import { createGitHubHarness } from "./chat-channels/github-harness.js";
import { createRetryFixtures } from "./chat-channels/retry-fixtures.js";

describeEmbeddedPostgres(
  "POST /api/issues/:id/recovery-actions/resolve under real agents 55P03 contention",
  () => {
    const h = createChatChannelHarness();
    let db!: TestDb;
    beforeAll(() => {
      db = h.db;
    });
    const gh = createGitHubHarness(h);
    const rf = createRetryFixtures(h, gh);

    async function seedBlockedChatRecovery() {
      const f = await rf.failedChatRetryFixture("slack", "U_OWNER", true);
      const recovery = await issueRecoveryActionService(db).upsertSourceScoped({
        companyId: f.fixture.companyId,
        sourceIssueId: f.issue.id,
        kind: "active_run_watchdog",
        ownerType: "board",
        cause: "stranded_assigned_issue",
        fingerprint: `chat-recovery-55p03:${f.runId}`,
        evidence: {
          runId: f.runId,
          latestRunId: f.runId,
          latestIssueStatus: "blocked",
        },
        nextAction: "Restore execution",
        returnOwnerAgentId: f.fixture.assignedAgentId,
        wakePolicy: { type: "manual" },
      });
      return { ...f, recovery };
    }

    it("retries the entire transaction on real agents FOR SHARE NOWAIT 55P03 and resolves without duplicating the recovery action", async () => {
      const f = await seedBlockedChatRecovery();
      let observed55P03 = 0;
      let firstContentionHit!: () => void;
      const hit55P03 = new Promise<void>((resolve) => {
        firstContentionHit = resolve;
      });
      const prepareSpy = vi.fn(
        async (
          tx: Parameters<typeof f.service.prepareFailedChatRunRetry>[0],
          input: Parameters<typeof f.service.prepareFailedChatRunRetry>[1],
        ) => {
          try {
            return await f.service.prepareFailedChatRunRetry(tx, input);
          } catch (error) {
            if (isTransientLockContention(error) && postgresErrorCode(error) === "55P03") {
              observed55P03 += 1;
              if (observed55P03 === 1) firstContentionHit();
            }
            throw error;
          }
        },
      );
      const processSpy = vi.fn(async (actionId: string) =>
        f.service.processFailedChatRunRetry(actionId),
      );

      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = boardActor(f.fixture.companyId);
        next();
      });
      app.use(
        "/api",
        issueRoutes(db, h.createStorageService().storage, {
          chatRunRetries: {
            prepareFailedChatRunRetry: prepareSpy,
            processFailedChatRunRetry: processSpy,
          },
        }),
      );
      app.use(errorHandler);

      let agentLocked!: () => void;
      let releaseAgent!: () => void;
      const locked = new Promise<void>((resolve) => {
        agentLocked = resolve;
      });
      const released = new Promise<void>((resolve) => {
        releaseAgent = resolve;
      });

      const holder = db.transaction(async (tx) => {
        await tx
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.id, f.fixture.assignedAgentId))
          .for("update");
        agentLocked();
        await released;
      });
      await locked;

      const responsePromise = Promise.resolve().then(() =>
        request(app)
          .post(`/api/issues/${f.issue.id}/recovery-actions/resolve`)
          .send({
            actionId: f.recovery.id,
            outcome: "restored",
            sourceIssueStatus: "todo",
          }),
      );

      try {
        await Promise.race([
          hit55P03,
          responsePromise.then((res) => {
            throw new Error(
              `Expected 55P03 contention before response, got HTTP ${res.status}: ${JSON.stringify(res.body)}`,
            );
          }),
        ]);
      } finally {
        releaseAgent();
        await holder;
      }

      const res = await responsePromise;
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(observed55P03).toBeGreaterThanOrEqual(1);
      expect(prepareSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(processSpy).toHaveBeenCalledTimes(1);

      const [updatedIssue] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, f.issue.id));
      expect(updatedIssue?.status).toBe("todo");

      const recoveryRows = await db
        .select()
        .from(issueRecoveryActions)
        .where(
          and(
            eq(issueRecoveryActions.companyId, f.fixture.companyId),
            eq(issueRecoveryActions.sourceIssueId, f.issue.id),
          ),
        );
      expect(recoveryRows).toHaveLength(1);
      expect(recoveryRows[0]).toMatchObject({
        id: f.recovery.id,
        status: "resolved",
        outcome: "handed_back",
      });

      const retryActions = await db
        .select()
        .from(chatActions)
        .where(
          and(
            eq(chatActions.companyId, f.fixture.companyId),
            eq(chatActions.kind, "failed_run_retry"),
            eq(chatActions.providerActionId, `failed-run-retry:${f.runId}`),
          ),
        );
      expect(retryActions).toHaveLength(1);

      const resolvedActivities = await db
        .select()
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, f.fixture.companyId),
            eq(activityLog.entityId, f.issue.id),
            eq(activityLog.action, "issue.recovery_action_resolved"),
          ),
        );
      expect(resolvedActivities).toHaveLength(1);
    }, 30_000);

    it("returns retryable 409 without mutating state when agents FOR UPDATE stays held past retry exhaustion", async () => {
      const f = await seedBlockedChatRecovery();
      const processSpy = vi.fn(async (actionId: string) =>
        f.service.processFailedChatRunRetry(actionId),
      );

      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = boardActor(f.fixture.companyId);
        next();
      });
      app.use(
        "/api",
        issueRoutes(db, h.createStorageService().storage, {
          chatRunRetries: {
            prepareFailedChatRunRetry: f.service.prepareFailedChatRunRetry,
            processFailedChatRunRetry: processSpy,
          },
        }),
      );
      app.use(errorHandler);

      let agentLocked!: () => void;
      let releaseAgent!: () => void;
      const locked = new Promise<void>((resolve) => {
        agentLocked = resolve;
      });
      const released = new Promise<void>((resolve) => {
        releaseAgent = resolve;
      });

      const holder = db.transaction(async (tx) => {
        await tx
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.id, f.fixture.assignedAgentId))
          .for("update");
        agentLocked();
        await released;
      });
      await locked;

      let res: request.Response;
      try {
        res = await request(app)
          .post(`/api/issues/${f.issue.id}/recovery-actions/resolve`)
          .send({
            actionId: f.recovery.id,
            outcome: "restored",
            sourceIssueStatus: "todo",
          });
      } finally {
        releaseAgent();
        await holder;
      }

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details).toMatchObject({
        code: "recovery_resolution_busy",
        retryable: true,
      });
      expect(processSpy).not.toHaveBeenCalled();

      const [unchangedIssue] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, f.issue.id));
      expect(unchangedIssue?.status).toBe("blocked");

      const recoveryRows = await db
        .select()
        .from(issueRecoveryActions)
        .where(
          and(
            eq(issueRecoveryActions.companyId, f.fixture.companyId),
            eq(issueRecoveryActions.sourceIssueId, f.issue.id),
          ),
        );
      expect(recoveryRows).toHaveLength(1);
      expect(recoveryRows[0]?.status).toBe("active");

      const retryActions = await db
        .select()
        .from(chatActions)
        .where(
          and(
            eq(chatActions.companyId, f.fixture.companyId),
            eq(chatActions.kind, "failed_run_retry"),
            eq(chatActions.providerActionId, `failed-run-retry:${f.runId}`),
          ),
        );
      expect(retryActions).toHaveLength(0);
    }, 30_000);
  },
);

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres deferred-issue queued-run tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// Moving a task out of actionable work withdraws the runs queued for it, so a
// deferred or finished task does not keep its agent's run slots busy.
describeEmbeddedPostgres("queued runs when an issue moves to backlog, done or cancelled", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-deferred-issue-queued-runs-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.update(issues).set({ executionRunId: null, checkoutRunId: null });
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed(status: string) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Engineer",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Deferred work",
      status,
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });

    async function seedRun(runStatus: "queued" | "running") {
      const wakeupRequestId = randomUUID();
      const runId = randomUUID();
      await db.insert(agentWakeupRequests).values({
        id: wakeupRequestId,
        companyId,
        agentId,
        source: "automation",
        reason: "issue_commented",
        status: runStatus === "queued" ? "queued" : "claimed",
      });
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        invocationSource: "automation",
        triggerDetail: "system",
        status: runStatus,
        wakeupRequestId,
        startedAt: runStatus === "running" ? new Date() : null,
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "issue_commented",
          wakeCommentId: randomUUID(),
        },
      });
      return { runId, wakeupRequestId };
    }

    return { issueId, seedRun };
  }

  async function readRun(runId: string) {
    const [run] = await db
      .select({ status: heartbeatRuns.status, error: heartbeatRuns.error, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId));
    return run;
  }

  async function readWake(wakeupRequestId: string) {
    const [wake] = await db
      .select({ status: agentWakeupRequests.status })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    return wake?.status;
  }

  it.each(["backlog", "done", "cancelled"])(
    "cancels queued runs and leaves running runs alone when the issue moves to %s",
    async (nextStatus) => {
      const { issueId, seedRun } = await seed("todo");
      const queued = await seedRun("queued");
      const running = await seedRun("running");

      const updated = await issueService(db).update(issueId, { status: nextStatus });
      expect(updated?.status).toBe(nextStatus);

      expect(await readRun(queued.runId)).toEqual({
        status: "cancelled",
        errorCode: "issue_status_changed",
        error: `Cancelled because the issue moved from todo to ${nextStatus} before the queued run could start`,
      });
      expect(await readWake(queued.wakeupRequestId)).toBe("cancelled");
      expect(await readRun(running.runId)).toMatchObject({ status: "running", errorCode: null });
    },
  );

  it("keeps queued runs when the issue moves between actionable statuses", async () => {
    const { issueId, seedRun } = await seed("todo");
    const queued = await seedRun("queued");

    await issueService(db).update(issueId, { status: "in_progress" });

    expect(await readRun(queued.runId)).toMatchObject({ status: "queued", errorCode: null });
    expect(await readWake(queued.wakeupRequestId)).toBe("queued");
  });
});

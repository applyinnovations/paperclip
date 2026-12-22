import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, applyPendingMigrations, companies, createDb, heartbeatRuns, issues, issueThreadInteractions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../../__tests__/helpers/external-test-database.js";
import { createReleaseIssueExecution } from "../application/use-cases.js";
import { createPostgresWakeQueueAdapter } from "./postgres.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_CHAT_WAKE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

// A person's answer saved behind a run is owed input only when it arrived after
// the finishing run started. An answer resolved earlier (including a declined
// connection request resolved while the task was blocked) was already in that
// run's task history, so it must not reopen the task the run completed.
describe.skipIf(!support.supported)("release of a saved interaction wake behind a run that closed the task", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;

  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("wake-owed-interaction-");
    const url = external ?? database!.connectionString;
    if (external) await applyPendingMigrations(url);
    db = createDb(url, { maxConnections: 4 });
    const [company] = await db.insert(companies).values({ name: "Owed interaction fixture", issuePrefix: "OIA" }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Worker", adapterType: "process" }).returning();
    companyId = company.id;
    agentId = agent.id;
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function seed(kind: "connection_intent" | "ask_user_questions", status: "rejected" | "answered", resolvedBeforeRun: boolean) {
    const now = Date.now();
    const runStartedAt = new Date(now - 60_000);
    const resolvedAt = new Date(resolvedBeforeRun ? now - 8 * 86_400_000 : now - 30_000);
    const [issue] = await db.insert(issues).values({ companyId, title: "Finish the task", status: "done",
      assigneeAgentId: agentId, completedAt: new Date(now - 1_000) }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded",
      invocationSource: "assignment", triggerDetail: "system", startedAt: runStartedAt, finishedAt: new Date(),
      contextSnapshot: { issueId: issue.id, wakeReason: "issue_assigned" } }).returning();
    await db.update(issues).set({ executionRunId: run.id, executionLockedAt: new Date() }).where(eq(issues.id, issue.id));
    const [card] = await db.insert(issueThreadInteractions).values({ companyId, issueId: issue.id, kind, status,
      payload: { version: 1, prompt: "Connect?", serviceName: "Anthropic" }, result: { version: 1 },
      createdByAgentId: agentId, resolvedByUserId: "board-user", resolvedAt }).returning();
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation",
      triggerDetail: "system", reason: "issue_commented", status: "deferred_issue_execution",
      requestedByActorType: "user", requestedByActorId: "board-user",
      payload: { issueId: issue.id, mutation: "interaction", interactionId: card.id, interactionKind: kind, interactionStatus: status },
    }).returning();
    return { issue, run, wake };
  }

  function release() {
    return createReleaseIssueExecution({
      issueLock: createPostgresWakeQueueAdapter(db, {
        resolveResponsibleUserId: async () => "board-user",
        getRoutineEnv: async () => ({ routineId: null, env: null, responsibleUserId: null }),
        resolveSessionBeforeForWakeup: async () => null,
      } as never),
      recovery: {} as never,
    });
  }

  it.each([
    ["a declined connection request", "connection_intent", "rejected"],
    ["an answered question", "ask_user_questions", "answered"],
  ] as const)("cancels a stale wake for %s resolved before the finishing run started", async (_label, kind, status) => {
    const { issue, run, wake } = await seed(kind, status, true);
    const result = await release()({ companyId, runId: run.id, now: new Date() });
    expect(result.outcome.kind).toBe("released");
    expect(result.postCommitEffects.filter((effect) => effect.kind === "issue_reopened")).toEqual([]);
    const [task] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(task.status).toBe("done");
    const [saved] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id));
    expect(saved.status).toBe("cancelled");
  });

  it("still reopens and delivers an answer that arrived during the finishing run", async () => {
    const { issue, run, wake } = await seed("ask_user_questions", "answered", false);
    const result = await release()({ companyId, runId: run.id, now: new Date() });
    expect(result.outcome.kind).toBe("promoted");
    expect(result.postCommitEffects).toContainEqual(expect.objectContaining({ kind: "issue_reopened", reopenedFrom: "done", reopenedTo: "in_progress" }));
    const [task] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(task.status).toBe("in_progress");
    const [saved] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id));
    expect(saved.status).not.toBe("cancelled");
  });
});

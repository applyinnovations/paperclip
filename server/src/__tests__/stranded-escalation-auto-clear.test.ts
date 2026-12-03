import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import { recoveryService } from "../services/recovery/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("stranded escalation auto-clear", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("stranded-auto-clear-");
    db = createDb(external ?? temporary!.connectionString);
    db.$client.options.onnotice = () => {};
  }, 30_000);
  afterEach(async () => { vi.restoreAllMocks(); await db.execute(sql`truncate companies cascade`); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  const enqueueWakeup = vi.fn(async () => { throw new Error("Unexpected recovery wake"); });
  const createdAt = new Date(Date.now() - 60 * 60_000);

  /** A board escalation as `ensureSourceScopedStrandedRecoveryAction` leaves it, created an hour ago. */
  async function fixture(overrides: Partial<typeof issueRecoveryActions.$inferInsert> = {}) {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Recovery", issuePrefix: `S${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Owner", role: "engineer", status: "idle" });
    const [issue] = await db.insert(issues).values({ companyId, title: "Source", status: "blocked", assigneeAgentId: agentId }).returning();
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: issue.id, kind: "stranded_assigned_issue", ownerType: "board",
      previousOwnerAgentId: agentId, returnOwnerAgentId: agentId, cause: "stranded_assigned_issue",
      fingerprint: `source_scoped_recovery:${companyId}:${issue.id}:stranded_assigned_issue`,
      evidence: { routingPolicy: "board_escalation_no_takeover_v1" }, nextAction: "Board operator: inspect",
      wakePolicy: { type: "board_escalation", reason: "stranded_assigned_issue", preservesSourceAssignee: true },
      createdAt, updatedAt: createdAt, ...overrides,
    }).returning();
    return { companyId, agentId, issue, action };
  }

  async function run(f: Awaited<ReturnType<typeof fixture>>, status: string, at: Date) {
    const [row] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status,
      contextSnapshot: { issueId: f.issue.id }, createdAt: at, startedAt: at, finishedAt: at }).returning();
    return row;
  }

  async function readAction(id: string) {
    const [row] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, id));
    return row;
  }

  const reconcile = (companyId: string) =>
    recoveryService(db, { enqueueWakeup }).reconcileActiveRecoveryActions({ companyId });

  it("resolves a board escalation once a run on the source succeeds after it", async () => {
    const f = await fixture();
    await run(f, "failed", new Date(createdAt.getTime() - 60_000));
    expect((await reconcile(f.companyId)).resolved).toBe(0);
    expect(await readAction(f.action.id)).toMatchObject({ status: "active" });

    const succeeded = await run(f, "succeeded", new Date(createdAt.getTime() + 60_000));
    expect((await reconcile(f.companyId)).resolved).toBe(1);
    expect(await readAction(f.action.id)).toMatchObject({ status: "resolved", outcome: "restored",
      resolutionNote: `source_run_succeeded:${succeeded.id}` });
  });

  it("resolves a board escalation while a run started after it is running", async () => {
    const f = await fixture();
    await run(f, "running", new Date(createdAt.getTime() + 60_000));
    expect((await reconcile(f.companyId)).resolved).toBe(1);
    expect(await readAction(f.action.id)).toMatchObject({ status: "resolved",
      resolutionNote: "new_source_execution_path" });
  });

  it("keeps the escalation while the newest run since it failed again", async () => {
    const f = await fixture();
    await run(f, "succeeded", new Date(createdAt.getTime() + 60_000));
    await run(f, "failed", new Date(createdAt.getTime() + 120_000));
    expect((await reconcile(f.companyId)).resolved).toBe(0);
    expect(await readAction(f.action.id)).toMatchObject({ status: "active" });
  });

  it("resolves a board escalation once the source leaves blocked", async () => {
    const f = await fixture();
    expect((await reconcile(f.companyId)).resolved).toBe(0);
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issue.id));
    expect((await reconcile(f.companyId)).resolved).toBe(1);
    expect(await readAction(f.action.id)).toMatchObject({ status: "resolved", resolutionNote: "source_unblocked:todo" });
  });

  it("clears every stale escalation of one outage in a single pass", async () => {
    const outage = await Promise.all([fixture(), fixture(), fixture()]);
    for (const f of outage) await run(f, "succeeded", new Date(createdAt.getTime() + 60_000));
    for (const f of outage) expect((await reconcile(f.companyId)).resolved).toBe(1);
    const rows = await Promise.all(outage.map(f => readAction(f.action.id)));
    expect(rows.map(row => row.status)).toEqual(["resolved", "resolved", "resolved"]);
  });

  it("leaves the provider-quota wait and non-escalation stranded actions unchanged", async () => {
    const quota = await fixture({ ownerType: "system", cause: "provider_quota",
      wakePolicy: { type: "monitor_only", reason: "provider_quota" } });
    const restore = await fixture({ cause: "remote_workspace_restore_failed", wakePolicy: null });
    for (const f of [quota, restore]) {
      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issue.id));
      await run(f, "succeeded", new Date(createdAt.getTime() + 60_000));
      expect((await reconcile(f.companyId)).resolved).toBe(0);
      expect(await readAction(f.action.id)).toMatchObject({ status: "active" });
    }
  });
});

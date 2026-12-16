import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, createDb, executionWorkspaces, heartbeatRuns, issues } from "@paperclipai/db";
import { wakeWaitersOfStalledIssues, type BlockerStallWakeup } from "../services/recovery/blocker-stall-wakeups.js";
import { REMOTE_WORKSPACE_WRITER_PENDING_MESSAGE } from "../services/remote-workspace-writer-hold.js";
import { seedBlockerStall, seedBlockerStallCompany } from "./helpers/blocker-stall-fixture.js";
import { startRecoveryPostgres } from "./helpers/recovery-postgres.js";

describe("parent coverage of stalled siblings", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startRecoveryPostgres("stall-parent-");
    db = createDb(temporary.connectionString);
  }, 30_000);
  afterAll(async () => { await temporary?.cleanup(); });

  async function fixture(parent = true) {
    const company = await seedBlockerStallCompany(db);
    const f = await seedBlockerStall(db, company, { parent, dependents: 2 });
    const sibling = f.dependents[0]!, other = f.dependents[1]!;
    const [owner] = await db.insert(agents).values({ companyId: f.companyId, name: "Sibling owner", status: "idle" }).returning();
    await db.update(issues).set({ parentId: f.stall.parentId, assigneeAgentId: owner!.id }).where(eq(issues.id, sibling.id));
    const wakes: Parameters<BlockerStallWakeup>[1][] = [];
    const enqueue: BlockerStallWakeup = async (agentId, input) => {
      wakes.push(input);
      return db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId, source: input.source,
        reason: input.reason, status: "queued", payload: input.payload, idempotencyKey: input.idempotencyKey });
    };
    const sweep = (issueId?: string) => wakeWaitersOfStalledIssues(db, enqueue, { companyId: f.companyId, issueId });
    return { ...f, sibling, other, wakes, sweep };
  }

  it("wakes the parent and unrelated dependent only, including after the parent wake is queued", async () => {
    const f = await fixture();
    expect(await f.sweep()).toMatchObject({ woken: 2, deferred: 1, retryAt: null });
    expect(f.wakes.map(w => [w.payload.issueId, w.payload.relation])).toEqual(expect.arrayContaining([
      [f.parent!.id, "child"], [f.other.id, "blocker"],
    ]));
    expect(await f.sweep(f.sibling.id)).toMatchObject({ woken: 0, deferred: 1, retryAt: null });
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
    expect((await f.sweep(f.sibling.id)).woken).toBe(1);
  });

  it("does not treat two missing parents as a shared parent", async () => {
    const f = await fixture(false);
    expect((await f.sweep()).woken).toBe(2);
  });

  it.each([{ assigneeAgentId: null }, { assigneeAgentId: null, assigneeUserId: "user" },
    { status: "backlog" }, { status: "done" }, { status: "cancelled" }, { hiddenAt: new Date() }])(
    "falls back to the sibling for parent %j", async patch => {
      const f = await fixture();
      await db.update(issues).set(patch).where(eq(issues.id, f.parent!.id));
      expect((await f.sweep(f.sibling.id)).woken).toBe(1);
      expect(f.wakes[0]!.payload).toMatchObject({ issueId: f.sibling.id, relation: "blocker" });
    });

  it("falls back while the parent workspace refuses a start", async () => {
    const f = await fixture();
    const [workspace] = await db.insert(executionWorkspaces).values({ companyId: f.companyId,
      sourceIssueId: f.parent!.id, name: "Held workspace", mode: "isolated_workspace", strategyType: "project_primary",
      status: "active", providerType: "cloud_sandbox", metadata: { remoteWorkspace: {
        schema: "paperclip.remote-workspace.v1", epoch: 3, snapshotId: randomUUID(), source: { kind: "empty" },
        writerRunId: randomUUID(), dirty: true, location: null,
      } } }).returning();
    await db.update(issues).set({ executionWorkspaceId: workspace!.id }).where(eq(issues.id, f.parent!.id));
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
      status: "failed", error: REMOTE_WORKSPACE_WRITER_PENDING_MESSAGE, contextSnapshot: { issueId: f.parent!.id } });
    expect((await f.sweep(f.sibling.id)).woken).toBe(1);
  });

  it.each(["workspace_validation_failed", "adapter_failed"])("falls back after parent failure (%s)", async errorCode => {
    const f = await fixture();
    await f.sweep(f.parent!.id);
    const fail = async () => {
      const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
        invocationSource: "automation", status: "failed", errorCode, contextSnapshot: f.wakes[0]!.contextSnapshot }).returning();
      await db.update(agentWakeupRequests).set({ status: "failed", runId: run!.id })
        .where(eq(agentWakeupRequests.companyId, f.companyId));
    };
    await fail();
    if (errorCode === "adapter_failed") {
      await fail();
      expect((await f.sweep(f.sibling.id)).woken).toBe(0);
      await fail();
    }
    expect((await f.sweep(f.sibling.id)).woken).toBe(1);
  });
});

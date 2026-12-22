// APP-1402 / APP-5688 (fork-owned): blocking-relation cycles must not break
// blocker writes, active recovery reconciliation or merge-owner (plugin) wakes,
// and cycle repair must be serialized with every `blocks` edge writer. Kept out
// of the upstream test files so upstream intakes do not conflict with it.
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issues,
  type Db,
} from "@paperclipai/db";
import {
  findCycleCreatingBlockersInCompany,
  lockCompanyBlockingGraph,
  lockCompanyBlockingGraphForRepair,
  repairBlockingCycles,
} from "../services/issue-blocking-cycles.js";
import { issueService } from "../services/issues.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { heartbeatService } from "../services/heartbeat.js";
import { recoveryService } from "../services/recovery/service.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_ISSUE_BLOCKING_CYCLES_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

function issuePrefix(id: string) {
  return `T${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
}

(support.supported ? describe : describe.skip)("blocking-relation cycles", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db!: Db;
  let svc!: ReturnType<typeof issueService>;

  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("issue-blocking-cycles-");
    db = createDb(external ?? temporary!.connectionString, { maxConnections: 6 });
    db.$client.options.onnotice = () => {};
    svc = issueService(db);
  }, 30_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    // A plugin wake can dispatch a heartbeat run fire-and-forget.
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    await db.execute(sql`truncate companies cascade`);
  });
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await temporary?.cleanup();
  });

  async function seedCompany(companyId = randomUUID()) {
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: issuePrefix(companyId),
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }
  const waitingLocks = async (locktypes: string[]) => {
    const rows = await db.execute(sql`select count(*)::int as n from pg_locks
      where not granted and locktype in ${sql.raw(`(${locktypes.map((type) => `'${type}'`).join(", ")})`)}`);
    return Number((rows as unknown as Array<{ n: number }>)[0]?.n ?? 0);
  };
  const edgesOf = (companyId: string) => db
    .select({ issueId: issueRelations.issueId, relatedIssueId: issueRelations.relatedIssueId })
    .from(issueRelations)
    .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks")));
  const repairActivity = async (companyId: string) =>
    (await db.select().from(activityLog).where(eq(activityLog.companyId, companyId)))
      .filter((row) => row.action === "issue.blocker_cycle_repaired");

  describe("issue service", () => {
    it("keeps updates of members of a pre-existing cycle working and repairs the cycle", async () => {
      const companyId = await seedCompany();
      const issueA = randomUUID();
      const issueB = randomUUID();
      const issueC = randomUUID();
      const release = randomUUID();
      await db.insert(issues).values([
        { id: issueA, companyId, title: "Issue A", status: "blocked", priority: "medium" },
        { id: issueB, companyId, title: "Issue B", status: "blocked", priority: "medium" },
        { id: issueC, companyId, title: "Issue C", status: "todo", priority: "medium" },
        { id: release, companyId, title: "Release", status: "blocked", priority: "medium" },
      ]);
      // A cycle persisted by an older path: B blocks A (older) and A blocks B (newer).
      await db.insert(issueRelations).values([
        { companyId, issueId: issueB, relatedIssueId: issueA, type: "blocks", createdAt: new Date("2026-01-01T00:00:00Z") },
        { companyId, issueId: issueA, relatedIssueId: issueB, type: "blocks", createdAt: new Date("2026-01-02T00:00:00Z") },
        { companyId, issueId: issueA, relatedIssueId: release, type: "blocks", createdAt: new Date("2026-01-03T00:00:00Z") },
      ]);

      // Re-asserting an existing blocker no longer fails on the existing cycle.
      await expect(svc.update(issueB, { blockedByIssueIds: [issueA] })).resolves.toBeTruthy();
      // A genuinely new cyclic edge is still refused.
      await expect(svc.update(issueA, { blockedByIssueIds: [issueB, release] }))
        .rejects.toMatchObject({ status: 422 });
      expect(await findCycleCreatingBlockersInCompany(db, companyId, issueA, [release, issueB, issueC]))
        .toEqual([release, issueB]);

      const repaired = await repairBlockingCycles(db, { companyId, issueIds: [release], reason: "test" });
      expect(repaired.removed).toEqual([
        expect.objectContaining({ blockerIssueId: issueA, blockedIssueId: issueB }),
      ]);
      const remaining = await edgesOf(companyId);
      expect(remaining).toEqual(expect.arrayContaining([
        { issueId: issueB, relatedIssueId: issueA },
        { issueId: issueA, relatedIssueId: release },
      ]));
      expect(remaining).not.toContainEqual({ issueId: issueA, relatedIssueId: issueB });
      expect(await repairActivity(companyId)).toHaveLength(1);
      expect((await repairBlockingCycles(db, { companyId, reason: "test" })).removed).toEqual([]);
    });

    it("serializes cycle repair with a concurrent blocker write that breaks the cycle", async () => {
      const companyId = await seedCompany();
      const issueA = randomUUID();
      const issueB = randomUUID();
      await db.insert(issues).values([
        { id: issueA, companyId, title: "Issue A", status: "blocked", priority: "medium" },
        { id: issueB, companyId, title: "Issue B", status: "blocked", priority: "medium" },
      ]);
      // A blocks B (older), B blocks A (newer): a repair would break B -> A.
      await db.insert(issueRelations).values([
        { companyId, issueId: issueA, relatedIssueId: issueB, type: "blocks", createdAt: new Date("2026-01-01T00:00:00Z") },
        { companyId, issueId: issueB, relatedIssueId: issueA, type: "blocks", createdAt: new Date("2026-01-02T00:00:00Z") },
      ]);

      // A blocker write holds the graph lock and has already removed A -> B, breaking the cycle.
      let releaseWriter!: () => void;
      let writerHoldsLock!: () => void;
      const writerReleased = new Promise<void>((resolve) => { releaseWriter = resolve; });
      const lockHeld = new Promise<void>((resolve) => { writerHoldsLock = resolve; });
      const writer = db.transaction(async (tx) => {
        await lockCompanyBlockingGraph(tx, companyId);
        await tx.delete(issueRelations).where(and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.issueId, issueA),
          eq(issueRelations.relatedIssueId, issueB),
        ));
        writerHoldsLock();
        await writerReleased;
      });
      await lockHeld;

      // The repair must wait for the writer instead of planning against the stale cycle.
      const repair = repairBlockingCycles(db, { companyId, reason: "test" });
      await vi.waitFor(async () => expect(await waitingLocks(["advisory"])).toBe(1));
      releaseWriter();
      await writer;

      expect((await repair).removed).toEqual([]);
      expect(await edgesOf(companyId)).toEqual([{ issueId: issueB, relatedIssueId: issueA }]);
      expect(await repairActivity(companyId)).toHaveLength(0);

      // Ordinary blocker writes wait for a running repair, so they cannot interleave with it either.
      let releaseHolder!: () => void;
      let holderLocked!: () => void;
      const holderReleased = new Promise<void>((resolve) => { releaseHolder = resolve; });
      const holderHoldsLock = new Promise<void>((resolve) => { holderLocked = resolve; });
      const holder = db.transaction(async (tx) => {
        await lockCompanyBlockingGraphForRepair(tx, companyId);
        holderLocked();
        await holderReleased;
      });
      await holderHoldsLock;
      let updateSettled = false;
      const update = svc.update(issueA, { blockedByIssueIds: [] }).finally(() => { updateSettled = true; });
      await vi.waitFor(async () => expect(await waitingLocks(["advisory"])).toBe(1));
      expect(updateSettled).toBe(false);
      releaseHolder();
      await holder;
      await update;
      expect(await edgesOf(companyId)).toEqual([]);
    });

    describe("concurrent blocker writers", () => {
      const seedWriters = async () => {
        const companyId = await seedCompany();
        const issueA = randomUUID();
        const issueB = randomUUID();
        const issueC = randomUUID();
        await db.insert(issues).values([
          { id: issueA, companyId, title: "Issue A", status: "todo", priority: "medium" },
          { id: issueB, companyId, title: "Issue B", status: "blocked", priority: "medium" },
          { id: issueC, companyId, title: "Issue C", status: "todo", priority: "medium" },
        ]);
        // B starts blocked by C; one writer clears B's blockers.
        await db.insert(issueRelations).values({ companyId, issueId: issueC, relatedIssueId: issueB, type: "blocks" });
        return { companyId, issueA, issueB, issueC };
      };

      // T2 holds B's row (as update.runUpdate does) before reaching the graph lock.
      // T1 updates A to be blocked by B: it holds A and the graph lock and waits on B.
      // T2 then clears B's blockers, which needs the graph lock. With an exclusive
      // writer lock this is a 40P01 deadlock between two valid acyclic updates.
      const startInterleaving = async (ids: Awaited<ReturnType<typeof seedWriters>>) => {
        let releaseT2!: () => void;
        let t2HoldsB!: () => void;
        const t2Release = new Promise<void>((resolve) => { releaseT2 = resolve; });
        const t2Locked = new Promise<void>((resolve) => { t2HoldsB = resolve; });
        const t2 = db.transaction(async (tx) => {
          await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, ids.issueB)).for("update");
          t2HoldsB();
          await t2Release;
          return svc.update(ids.issueB, { blockedByIssueIds: [] }, tx);
        });
        await t2Locked;
        const t1 = svc.update(ids.issueA, { blockedByIssueIds: [ids.issueB] });
        // T1 is now waiting on B's row while holding A and the graph lock.
        await vi.waitFor(async () => expect(await waitingLocks(["transactionid", "tuple"])).toBeGreaterThan(0));
        return { t1, t2, releaseT2 };
      };

      it("does not deadlock when a writer holding a source row waits for the graph lock", async () => {
        const ids = await seedWriters();
        const { t1, t2, releaseT2 } = await startInterleaving(ids);
        releaseT2();

        await expect(t2).resolves.toBeTruthy();
        await expect(t1).resolves.toBeTruthy();
        expect(await edgesOf(ids.companyId)).toEqual([{ issueId: ids.issueB, relatedIssueId: ids.issueA }]);
      });

      it("does not deadlock when a cycle repair is queued between the two writers", async () => {
        const ids = await seedWriters();
        const { t1, t2, releaseT2 } = await startInterleaving(ids);
        // The repair queues for the exclusive graph lock behind T1's shared hold;
        // T2's shared request then queues behind the repair. PostgreSQL resolves
        // this soft wait cycle by granting T2 ahead of the repair, without aborting.
        const repair = repairBlockingCycles(db, { companyId: ids.companyId, reason: "test" });
        await vi.waitFor(async () => expect(await waitingLocks(["advisory"])).toBe(1));
        releaseT2();

        await expect(t2).resolves.toBeTruthy();
        await expect(t1).resolves.toBeTruthy();
        expect((await repair).removed).toEqual([]);
        expect(await edgesOf(ids.companyId)).toEqual([{ issueId: ids.issueB, relatedIssueId: ids.issueA }]);
      }, 20_000);
    });
  });

  describe("plugin wakes", () => {
    function createEventBusStub() {
      return { forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }) } as any;
    }

    it("breaks a blocking cycle that holds a plugin wakeup", async () => {
      const companyId = await seedCompany();
      const agentId = randomUUID();
      await db.insert(agents).values({
        id: agentId, companyId, name: "Engineer", role: "engineer", status: "idle",
        adapterType: "process", adapterConfig: { command: "true" }, runtimeConfig: {}, permissions: {},
      });
      const reviewIssueId = randomUUID();
      const mergeIssueId = randomUUID();
      await db.insert(issues).values([
        { id: reviewIssueId, companyId, title: "Review", status: "blocked", priority: "medium" },
        { id: mergeIssueId, companyId, title: "Merge approved PR", status: "blocked", priority: "medium", assigneeAgentId: agentId },
      ]);
      await db.insert(issueRelations).values([
        { companyId, issueId: mergeIssueId, relatedIssueId: reviewIssueId, type: "blocks", createdAt: new Date("2026-01-01T00:00:00Z") },
        // The newer edge closed the deadlock: the merge waits on a review that waits on the merge.
        { companyId, issueId: reviewIssueId, relatedIssueId: mergeIssueId, type: "blocks", createdAt: new Date("2026-01-02T00:00:00Z") },
      ]);

      const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
      // The fixture has no dispatchable user, so only the blocker gate is asserted here.
      const outcome = await services.issues
        .requestWakeup({ issueId: mergeIssueId, companyId, reason: "merge_owner" })
        .then(() => null, (error: unknown) => error);
      expect(outcome instanceof Error ? outcome.message : "").not.toContain("blocked by unresolved blockers");
      expect(await edgesOf(companyId)).toEqual([{ issueId: mergeIssueId, relatedIssueId: reviewIssueId }]);
    });

    it("still refuses a plugin wakeup when an acyclic unresolved blocker remains", async () => {
      const companyId = await seedCompany();
      const agentId = randomUUID();
      await db.insert(agents).values({
        id: agentId, companyId, name: "Engineer", role: "engineer", status: "idle",
        adapterType: "process", adapterConfig: { command: "true" }, runtimeConfig: {}, permissions: {},
      });
      const blockerId = randomUUID();
      const mergeIssueId = randomUUID();
      await db.insert(issues).values([
        { id: blockerId, companyId, title: "Real Blocker", status: "in_progress", priority: "medium" },
        { id: mergeIssueId, companyId, title: "Merge approved PR", status: "blocked", priority: "medium", assigneeAgentId: agentId },
      ]);
      await db.insert(issueRelations).values([
        { companyId, issueId: blockerId, relatedIssueId: mergeIssueId, type: "blocks", createdAt: new Date("2026-01-01T00:00:00Z") },
      ]);

      const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
      await expect(
        services.issues.requestWakeup({ issueId: mergeIssueId, companyId, reason: "merge_owner" }),
      ).rejects.toMatchObject({
        name: "PluginWakeRefusedError",
        message: "Issue is blocked by unresolved blockers",
        data: expect.objectContaining({
          reason: "blocked_by_unresolved_blockers",
          blockerIssueIds: [blockerId],
        }),
      });
      expect(await edgesOf(companyId)).toEqual([{ issueId: blockerId, relatedIssueId: mergeIssueId }]);
    });
  });

  describe("active recovery reconciliation", () => {
    async function fixture() {
      const companyId = await seedCompany(), agentId = randomUUID();
      await db.insert(agents).values({ id: agentId, companyId, name: "Owner", role: "engineer", status: "idle" });
      const [issue] = await db.insert(issues).values({ companyId, title: "Source", status: "blocked", assigneeAgentId: agentId }).returning();
      const [action] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issue.id,
        kind: "deliberate_wait_without_target", ownerType: "agent", ownerAgentId: agentId,
        cause: "deliberate_wait_without_target", fingerprint: "fixture", nextAction: "Decide",
        wakePolicy: { type: "bounded_recovery_owner" } }).returning();
      return { companyId, agentId, issue, action };
    }
    const enqueueWakeup = vi.fn(async () => { throw new Error("Unexpected recovery wake"); });

    it.each(["board", "agent"] as const)(
      "keeps a %s-owned action active when every healthy child only waits on the source", async ownerType => {
        const parent = await fixture();
        if (ownerType === "board") {
          await db.update(issueRecoveryActions).set({ ownerType: "board", ownerAgentId: null }).where(eq(issueRecoveryActions.id, parent.action.id));
        }
        const [waitingChild, interactionChild] = await db.insert(issues).values([
          // Healthy only through its dependency on the parent.
          { companyId: parent.companyId, title: "Waiting child", status: "blocked", parentId: parent.issue.id, assigneeAgentId: parent.agentId },
          // Healthy through a pending interaction, but also waits on the parent.
          { companyId: parent.companyId, title: "Interaction child", status: "todo", parentId: parent.issue.id, assigneeAgentId: parent.agentId },
        ]).returning();
        await db.insert(issueThreadInteractions).values({ companyId: parent.companyId, issueId: interactionChild.id,
          kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Child decision" } });
        await db.insert(issueRelations).values([
          { companyId: parent.companyId, issueId: parent.issue.id, relatedIssueId: waitingChild.id, type: "blocks" },
          { companyId: parent.companyId, issueId: parent.issue.id, relatedIssueId: interactionChild.id, type: "blocks" },
        ]);
        const relationsBefore = await edgesOf(parent.companyId);

        const result = await recoveryService(db, { enqueueWakeup }).reconcileActiveRecoveryActions({ companyId: parent.companyId });

        expect(result).toMatchObject({ resolved: 0 });
        const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, parent.action.id));
        expect(action.status).toBe("active");
        expect(action.resolutionNote).toBeNull();
        const [source] = await db.select().from(issues).where(eq(issues.id, parent.issue.id));
        expect(source.status).toBe(parent.issue.status);
        const relationsAfter = await edgesOf(parent.companyId);
        expect(relationsAfter).toHaveLength(relationsBefore.length);
        expect(relationsAfter).toEqual(expect.arrayContaining(relationsBefore));
      });

    it("restores a healthy-child action only through children that do not wait on the source", async () => {
      const parent = await fixture();
      await db.update(issueRecoveryActions).set({ ownerType: "board", ownerAgentId: null }).where(eq(issueRecoveryActions.id, parent.action.id));
      const [cyclicChild, usableChild] = await db.insert(issues).values([
        { companyId: parent.companyId, title: "Cyclic child", status: "blocked", parentId: parent.issue.id, assigneeAgentId: parent.agentId },
        { companyId: parent.companyId, title: "Usable child", status: "todo", parentId: parent.issue.id, assigneeAgentId: parent.agentId },
      ]).returning();
      await db.insert(issueThreadInteractions).values({ companyId: parent.companyId, issueId: usableChild.id,
        kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Child decision" } });
      await db.insert(issueRelations).values({ companyId: parent.companyId, issueId: parent.issue.id, relatedIssueId: cyclicChild.id, type: "blocks" });

      const result = await recoveryService(db, { enqueueWakeup }).reconcileActiveRecoveryActions({ companyId: parent.companyId });

      expect(result).toMatchObject({ resolved: 1 });
      const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, parent.action.id));
      expect(action.resolutionNote).toBe("durable_path_restored:healthy_child");
      const relations = await edgesOf(parent.companyId);
      expect(relations).toHaveLength(2);
      expect(relations).toEqual(expect.arrayContaining([
        { issueId: parent.issue.id, relatedIssueId: cyclicChild.id },
        { issueId: usableChild.id, relatedIssueId: parent.issue.id },
      ]));
      const [source] = await db.select().from(issues).where(eq(issues.id, parent.issue.id));
      expect(source.status).toBe("blocked");
    });

    it("breaks a persisted blocking cycle upstream of an active recovery source", async () => {
      const f = await fixture();
      const [a, b] = await db.insert(issues).values([
        { companyId: f.companyId, title: "A", status: "blocked" },
        { companyId: f.companyId, title: "B", status: "blocked" },
      ]).returning();
      await db.insert(issueRelations).values([
        { companyId: f.companyId, issueId: a.id, relatedIssueId: b.id, type: "blocks", createdAt: new Date("2026-01-01T00:00:00Z") },
        { companyId: f.companyId, issueId: b.id, relatedIssueId: a.id, type: "blocks", createdAt: new Date("2026-01-02T00:00:00Z") },
        { companyId: f.companyId, issueId: a.id, relatedIssueId: f.issue.id, type: "blocks", createdAt: new Date("2026-01-03T00:00:00Z") },
      ]);
      const result = await recoveryService(db, { enqueueWakeup }).reconcileActiveRecoveryActions({ companyId: f.companyId });
      expect(result).toMatchObject({ blockerCycleEdgesRemoved: 1 });
      const edges = await edgesOf(f.companyId);
      expect(edges).toHaveLength(2);
      expect(edges).not.toContainEqual({ issueId: b.id, relatedIssueId: a.id });
    });
  });
});

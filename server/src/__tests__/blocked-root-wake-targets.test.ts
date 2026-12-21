import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Registry } from "@prometheus-io/client";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issues,
  routines,
} from "@paperclipai/db";
import type { IssueUnblockDescriptor } from "@paperclipai/shared";
import {
  BLOCKED_ROOTS_WITHOUT_WAKE_TARGET_QUERY,
  createBlockedRootBurstLogger,
  registerDeliveryLifecycleMetrics,
  type BlockedRootsWithoutWakeTargetRow,
} from "../services/delivery-lifecycle-metrics.js";
import {
  collectDispositionRepairSourceState,
  readDispositionRepairDurableWaitingState,
} from "../services/recovery/disposition-repair.js";
import { recoveryService } from "../services/recovery/service.js";
import { issueService } from "../services/issues.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres blocked root wake target tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);

describe("blocked root burst log debounce", () => {
  const row = (rootIds: string[]): BlockedRootsWithoutWakeTargetRow => ({
    company_id: "c1",
    company: "Acme",
    cnt: rootIds.length,
    oldest_age_seconds: 18_000,
    root_ids: rootIds,
    root_identifiers: rootIds.map((id) => `ACM-${id}`),
  });

  it("logs once per interval for an unchanged set and at once when the set grows", () => {
    const warn = vi.fn();
    const log = createBlockedRootBurstLogger({ warn }, 30 * 60_000);

    log([row(["1", "2"])], 0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toEqual({
      event: "blocked_roots_without_wake_target_burst",
      companyId: "c1",
      company: "Acme",
      count: 2,
      oldestSeconds: 18_000,
      rootIdentifiers: ["ACM-1", "ACM-2"],
    });

    log([row(["1", "2"])], 10 * 60_000);
    log([row(["1"])], 20 * 60_000);
    expect(warn).toHaveBeenCalledTimes(1);

    log([row(["1", "3"])], 21 * 60_000);
    expect(warn).toHaveBeenCalledTimes(2);

    log([row(["1", "3"])], 52 * 60_000);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("caps identifiers at ten and stays quiet when nothing is dead", () => {
    const warn = vi.fn();
    const log = createBlockedRootBurstLogger({ warn });
    log([{ ...row([]), cnt: 0 }], 0);
    expect(warn).not.toHaveBeenCalled();

    const ids = Array.from({ length: 14 }, (_, index) => String(index));
    log([row(ids)], 0);
    expect(warn.mock.calls[0]![0].rootIdentifiers).toHaveLength(10);
    expect(warn.mock.calls[0]![0].count).toBe(14);
  });
});

describeEmbeddedPostgres("blocked root wake targets", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-blocked-root-wake-targets-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(agentWakeupRequests);
    await db.delete(issueThreadInteractions);
    await db.delete(issueRecoveryActions);
    await db.delete(issueRelations);
    await db.delete(routines);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const prefix = `B${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Acme", issuePrefix: prefix });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Builder", role: "engineer", status: "idle", adapterType: "claude_local",
    });
    let counter = 0;
    const blockedRoot = async (input: {
      descriptor?: IssueUnblockDescriptor | null;
      blockedHoursAgo?: number;
      assigneeUserId?: string | null;
      assigneeAgentId?: string | null;
      monitorNextCheckAt?: Date | null;
      status?: string;
    } = {}) => {
      const id = randomUUID();
      counter += 1;
      await db.insert(issues).values({
        id,
        companyId,
        identifier: `${prefix}-${counter}`,
        issueNumber: counter,
        title: `Root ${counter}`,
        status: input.status ?? "blocked",
        assigneeAgentId: input.assigneeAgentId === undefined ? agentId : input.assigneeAgentId,
        assigneeUserId: input.assigneeUserId ?? null,
        unblockDescriptor: input.descriptor === undefined
          ? { owner: { agentId }, action: "sweep follow-ups" }
          : input.descriptor,
        blockedTransitionAt: hoursAgo(input.blockedHoursAgo ?? 6),
        monitorNextCheckAt: input.monitorNextCheckAt ?? null,
      });
      return { id, identifier: `${prefix}-${counter}` };
    };
    const routine = async (status: string) => {
      const id = randomUUID();
      await db.insert(routines).values({ id, companyId, title: `Sweep ${status}`, status });
      return id;
    };
    return { companyId, agentId, blockedRoot, routine };
  }

  async function deadRootRow(companyId: string) {
    const rows = (await db.execute(BLOCKED_ROOTS_WITHOUT_WAKE_TARGET_QUERY)) as unknown as Array<Record<string, unknown>>;
    return rows.find((row) => row.company_id === companyId)!;
  }

  it("tracks a failed blocked root once and leaves real waits alone", async () => {
    const { companyId, agentId, blockedRoot } = await seedCompany();
    const orphan = await blockedRoot({ descriptor: null });
    await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation", status: "queued",
      payload: { issueId: orphan.id }, requestedAt: hoursAgo(4) });
    const external = await blockedRoot({ descriptor: { owner: { agentId }, action: "Wait on org/repo#21" } });
    const monitored = await blockedRoot({ monitorNextCheckAt: hoursAgo(-1) });
    const dependent = await blockedRoot();
    const retrying = await blockedRoot();
    await db.insert(issueRelations).values({ companyId, issueId: external.id, relatedIssueId: dependent.id, type: "blocks" });
    for (const root of [orphan, external, monitored, dependent, retrying]) {
      await db.insert(heartbeatRuns).values({
        companyId, agentId, issueId: root.id, status: "failed", createdAt: hoursAgo(3), finishedAt: hoursAgo(2),
      });
    }
    await db.insert(heartbeatRuns).values({
      companyId, agentId, issueId: retrying.id, status: "scheduled_retry", scheduledRetryAt: hoursAgo(-1),
    });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn() });
    await Promise.all([1, 2].map(() => recovery.reconcileStrandedAssignedIssues({ companyId, skipRelatedRecovery: true })));
    await recovery.reconcileActiveRecoveryActions({ companyId });
    expect(await db.select().from(issueRecoveryActions)).toMatchObject([
      { sourceIssueId: orphan.id, status: "active", kind: "stranded_assigned_issue" },
    ]);
  });

  it("requests one repair for a week-old prose wait and skips fresh waits", async () => {
    const { companyId, agentId, blockedRoot } = await seedCompany();
    const legacy = await blockedRoot({ blockedHoursAgo: 170, descriptor: { owner: "board", action: "Decide" } });
    await blockedRoot({ blockedHoursAgo: 167 });
    const enqueueWakeup = vi.fn(async () => {
      const [run] = await db.insert(heartbeatRuns).values({
        companyId, agentId, issueId: legacy.id, status: "succeeded",
      }).returning();
      return run!;
    });
    const recovery = recoveryService(db, { enqueueWakeup });
    for (let i = 0; i < 2; i++) await recovery.reconcileStrandedAssignedIssues({ companyId, skipRelatedRecovery: true });
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    expect(enqueueWakeup).toHaveBeenCalledWith(agentId, expect.objectContaining({
      payload: expect.objectContaining({ issueId: legacy.id }),
    }));
  });

  it("returns user work to todo only after the final dependency finishes, except during recovery", async () => {
    const { companyId, blockedRoot } = await seedCompany();
    const user = { assigneeAgentId: null, assigneeUserId: "board-user", descriptor: null };
    const ready = await blockedRoot(user);
    const held = await blockedRoot(user);
    const first = await blockedRoot({ status: "done" });
    const last = await blockedRoot({ status: "todo" });
    for (const root of [ready, held]) {
      for (const blocker of [first, last]) {
        await db.insert(issueRelations).values({ companyId, issueId: blocker.id, relatedIssueId: root.id, type: "blocks" });
      }
    }
    await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: held.id, kind: "stranded_assigned_issue", status: "active",
      ownerType: "agent", cause: "stranded_assigned_issue", fingerprint: "held", nextAction: "Repair",
    });
    const enqueueWakeup = vi.fn();
    const recovery = recoveryService(db, { enqueueWakeup });
    const status = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]?.status;
    await recovery.reconcileResolvedDependencyWakeBackstop({ companyId, blockerIssueId: first.id });
    expect(await status(ready.id)).toBe("blocked");
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, last.id));
    for (let i = 0; i < 2; i++) await recovery.reconcileResolvedDependencyWakeBackstop({ companyId, blockerIssueId: last.id });
    expect(await status(ready.id)).toBe("todo");
    expect(await status(held.id)).toBe("blocked");
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(await db.select().from(activityLog).where(eq(activityLog.entityId, ready.id))).toMatchObject([
      { action: "issue.updated", details: { status: "todo" } },
    ]);
  });

  it("requires running work, a retry or a monitor for zero-edge coverage", async () => {
    const { companyId, agentId, blockedRoot } = await seedCompany();
    const stale = await blockedRoot();
    await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation", status: "queued",
      payload: { issueId: stale.id }, requestedAt: hoursAgo(5) });
    const monitored = await blockedRoot({ monitorNextCheckAt: hoursAgo(-1) });
    const running = await blockedRoot();
    const retry = await blockedRoot();
    await db.insert(heartbeatRuns).values([
      { companyId, agentId, issueId: running.id, status: "running" },
      { companyId, agentId, issueId: retry.id, status: "scheduled_retry", scheduledRetryAt: hoursAgo(-1) },
    ]);
    const rows = await db.select().from(issues).where(eq(issues.companyId, companyId));
    const { attention } = await issueService(db).listBlockerAttentionBatch(companyId, rows);
    expect(attention.get(stale.id)).toMatchObject({ blockingTreeLive: false, state: "needs_attention" });
    for (const root of [running, monitored, retry]) {
      expect(attention.get(root.id)).toMatchObject({ blockingTreeLive: true, state: "covered" });
    }
  });

  it("counts only agent-owned prose-only roots blocked over 4h with nothing that will wake them", async () => {
    const { companyId, agentId, blockedRoot, routine } = await seedCompany();
    const own = { agentId };

    // Counted: legacy prose-only self-wait, a descriptor-less agent block, and a paused routine handoff.
    const legacyProse = await blockedRoot({ blockedHoursAgo: 9 });
    const noDescriptor = await blockedRoot({ descriptor: null, blockedHoursAgo: 5 });
    const pausedRoutine = await blockedRoot({
      descriptor: { owner: own, action: "later sweep", wakeTarget: { kind: "routine", routineId: await routine("paused") } },
    });

    // Not counted: concrete wake targets.
    await blockedRoot({
      descriptor: {
        owner: own,
        action: "Wait for the provider rollout",
        wakeTarget: { kind: "github_issue", repository: "org/provider-repo", number: 1228, waitKind: "provider_request" },
      },
    });
    await blockedRoot({ descriptor: { owner: own, action: "Wait for provider rollout on org/provider-repo#1228" } });
    await blockedRoot({ descriptor: { owner: own, action: "Wait for provider rollout on provider-repo#1228" } });
    await blockedRoot({ descriptor: { owner: own, action: "Merge after https://github.com/org/app-repo/pull/295" } });
    await blockedRoot({
      descriptor: { owner: own, action: "later sweep", wakeTarget: { kind: "routine", routineId: await routine("active") } },
    });
    await blockedRoot({
      descriptor: {
        owner: own, action: "check again", wakeTarget: { kind: "monitor", nextCheckAt: new Date(Date.now() + 3_600_000).toISOString() },
      },
    });
    await blockedRoot({ monitorNextCheckAt: new Date(Date.now() + 3_600_000) });

    // Not counted: too fresh, human-owned, or held by someone else.
    await blockedRoot({ blockedHoursAgo: 1 });
    await blockedRoot({ assigneeAgentId: null, assigneeUserId: "board-user" });
    await blockedRoot({ descriptor: { owner: "board", action: "Approve the rollout" } });
    const boardHeld = await blockedRoot();
    await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: boardHeld.id, kind: "deliberate_wait_without_target", status: "active",
      ownerType: "board", cause: "deliberate_wait_without_target", fingerprint: "held", nextAction: "Decide",
    });
    for (const ownerType of ["agent", "system"]) {
      await db.insert(issueRecoveryActions).values({
        companyId, sourceIssueId: (await blockedRoot()).id, kind: "stranded_assigned_issue",
        status: ownerType === "agent" ? "active" : "escalated", ownerType,
        cause: "stranded_assigned_issue", fingerprint: ownerType, nextAction: "Repair",
      });
    }
    const asking = await blockedRoot();
    await db.insert(issueThreadInteractions).values({
      companyId, issueId: asking.id, kind: "ask_user_questions", status: "pending",
      payload: { version: 1, questions: [] },
    } as unknown as typeof issueThreadInteractions.$inferInsert);
    const running = await blockedRoot();
    await db.insert(heartbeatRuns).values({
      companyId, agentId, issueId: running.id, status: "running", contextSnapshot: { issueId: running.id },
    });

    // A dependent behind an open blocker is not counted; nor is its open (todo) blocker.
    const dependent = await blockedRoot();
    const blocker = await blockedRoot({ status: "todo", descriptor: null });
    await db.insert(issueRelations).values({ companyId, issueId: blocker.id, relatedIssueId: dependent.id, type: "blocks" });

    const row = await deadRootRow(companyId);
    expect(row).toMatchObject({ company: "Acme", cnt: 3 });
    expect(Number(row.oldest_age_seconds)).toBeGreaterThanOrEqual(9 * 3600 - 5);
    expect(Number(row.oldest_age_seconds)).toBeLessThan(9 * 3600 + 60);
    expect(row.root_identifiers).toEqual([legacyProse.identifier, pausedRoutine.identifier, noDescriptor.identifier]);
    expect([...(row.root_ids as string[])].sort()).toEqual([legacyProse.id, noDescriptor.id, pausedRoutine.id].sort());
  });

  it("exports the gauges and logs the burst once per debounce window", async () => {
    const { companyId, blockedRoot } = await seedCompany();
    const first = await blockedRoot({ blockedHoursAgo: 8 });
    const warn = vi.fn();
    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, db, { refreshIntervalMs: 0, logger: { warn } });

    const scrape = async () => {
      const body = await registry.metrics();
      const value = (name: string) => {
        const match = body.match(new RegExp(`^${name}\\{company_id="${companyId}",company="Acme"\\} (\\S+)$`, "m"));
        return match ? Number(match[1]) : null;
      };
      return {
        count: value("paperclip_blocked_roots_without_wake_target"),
        oldest: value("paperclip_blocked_roots_without_wake_target_oldest_seconds"),
      };
    };

    const before = await scrape();
    expect(before.count).toBe(1);
    expect(before.oldest).toBeGreaterThanOrEqual(8 * 3600 - 5);
    const bursts = () => warn.mock.calls.filter(([obj]) => obj.event === "blocked_roots_without_wake_target_burst");
    expect(bursts()).toHaveLength(1);
    expect(bursts()[0]![0]).toMatchObject({ companyId, company: "Acme", count: 1, rootIdentifiers: [first.identifier] });

    await scrape();
    expect(bursts()).toHaveLength(1);

    const second = await blockedRoot({ blockedHoursAgo: 5 });
    expect((await scrape()).count).toBe(2);
    expect(bursts()).toHaveLength(2);
    expect(bursts()[1]![0].rootIdentifiers).toEqual([first.identifier, second.identifier]);

    await db.delete(issues);
    const after = await scrape();
    expect(after).toEqual({ count: 0, oldest: 0 });
  });

  it("treats GitHub and active-routine wake targets as durable waits, but not prose", async () => {
    const { agentId, blockedRoot, routine } = await seedCompany();
    const own = { agentId };
    const read = async (id: string) => {
      const [issue] = await db.select().from(issues).where(eq(issues.id, id));
      const [waiting, collected] = await Promise.all([
        readDispositionRepairDurableWaitingState(db, { issue: issue! }),
        collectDispositionRepairSourceState(db, { issue: issue! }),
      ]);
      expect(collected.durablePathReason).toBe(waiting.durablePathReason);
      return waiting;
    };

    const structured = await blockedRoot({
      descriptor: {
        owner: own, action: "Wait for the provider",
        wakeTarget: { kind: "github_issue", repository: "org/provider-repo", number: 1228, waitKind: "provider_request" },
      },
    });
    const prose = await blockedRoot({ descriptor: { owner: own, action: "Wait for provider rollout on org/provider-repo#1228" } });
    const pr = await blockedRoot({ descriptor: { owner: own, action: "Wait for https://github.com/org/app-repo/pull/295" } });
    const active = await blockedRoot({
      descriptor: { owner: own, action: "later sweep", wakeTarget: { kind: "routine", routineId: await routine("active") } },
    });
    const paused = await blockedRoot({
      descriptor: { owner: own, action: "later sweep", wakeTarget: { kind: "routine", routineId: await routine("paused") } },
    });
    const sweep = await blockedRoot({ descriptor: { owner: own, action: "sweep follow-ups" } });

    expect(await read(structured.id)).toEqual({ hasDurableWaitingPath: true, durablePathReason: "external_wake_target" });
    expect(await read(prose.id)).toEqual({ hasDurableWaitingPath: true, durablePathReason: "external_wake_target" });
    expect(await read(pr.id)).toEqual({ hasDurableWaitingPath: true, durablePathReason: "external_wake_target" });
    expect(await read(active.id)).toEqual({ hasDurableWaitingPath: true, durablePathReason: "routine_handoff" });
    expect(await read(paused.id)).toEqual({ hasDurableWaitingPath: false, durablePathReason: null });
    expect(await read(sweep.id)).toEqual({ hasDurableWaitingPath: false, durablePathReason: null });
  });

  it("reports wake targets on blocker attention without changing tree liveness", async () => {
    const { companyId, agentId, blockedRoot, routine } = await seedCompany();
    const own = { agentId };
    const provider = await blockedRoot({ descriptor: { owner: own, action: "Wait for provider rollout on org/provider-repo#1228" } });
    const handoff = await blockedRoot({
      descriptor: { owner: own, action: "later sweep", wakeTarget: { kind: "routine", routineId: await routine("active") } },
    });
    const sweep = await blockedRoot();
    const rows = await db
      .select({
        id: issues.id, companyId: issues.companyId, parentId: issues.parentId, identifier: issues.identifier,
        title: issues.title, status: issues.status, assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
      })
      .from(issues)
      .where(eq(issues.companyId, companyId));

    const { attention } = await issueService(db).listBlockerAttentionBatch(companyId, rows);

    expect(attention.get(provider.id)).toMatchObject({
      blockingTreeLive: false, hasWakeTarget: true, wakeTargetKind: "github_issue",
    });
    expect(attention.get(handoff.id)).toMatchObject({
      blockingTreeLive: false, hasWakeTarget: true, wakeTargetKind: "routine",
    });
    expect(attention.get(sweep.id)).toMatchObject({
      blockingTreeLive: false, hasWakeTarget: false, wakeTargetKind: null,
    });
  });
});

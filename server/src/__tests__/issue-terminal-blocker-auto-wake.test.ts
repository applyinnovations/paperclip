import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueRelations, issues, type Db,
} from "@paperclipai/db";
import { ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON } from "@paperclipai/shared";
import { attentionService } from "../services/attention.js";
import { loadTerminalBlockerAutoWakeStates, terminalBlockerAutoWakeKey } from "../services/attention-source-eligibility.js";
import { decisionRetentionService } from "../services/decision-retention.js";
import { ROUTABLE_BLOCKED_ROLLOUT_AT } from "../services/routable-blocked.js";
import { recoveryService } from "../services/recovery/service.js";
import { terminalBlockerManagerWakeKey, wakeStrandedTerminalBlocker } from "../services/recovery/terminal-blocker-auto-wake.js";
import { createHeartbeatQueue, shouldDeferFollowupWakeForSameIssue, shouldQueueFollowupForRunningIssueWake } from "../services/heartbeat/queue.js";
import { mergeCoalescedContextSnapshot } from "../services/heartbeat/run-preparation.js";
import { createWakeQueue } from "../modules/wake-queue/index.js";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

// Lets a test change the blocker right after the eligibility snapshot is
// taken, before anything else the sweep reads. Passthrough otherwise.
const afterAutoWakeSnapshot = vi.hoisted(() => ({ once: null as null | (() => Promise<void>) }));
vi.mock("../services/attention-source-eligibility.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/attention-source-eligibility.js")>();
  return { ...actual, loadTerminalBlockerAutoWakeStates: async (...args: Parameters<typeof actual.loadTerminalBlockerAutoWakeStates>) => {
    const states = await actual.loadTerminalBlockerAutoWakeStates(...args);
    const hook = afterAutoWakeSnapshot.once;
    afterAutoWakeSnapshot.once = null;
    if (hook) await hook();
    return states;
  } };
});

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const MINUTE = 60_000;
const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE);

// APP-761: overnight 2026-11-27/28 the board got 17 blocker_attention cards for
// terminal blockers that sat in_review/todo on an idle, unpaused agent. Each
// owner only needed a wake; Paperclip now sends it before asking the board.
(support.supported ? describe : describe.skip)("issue_terminal_blocker_stranded auto-wake", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("terminal-blocker-auto-wake-");
    db = createDb(external ?? temporary!.connectionString);
    db.$client.options.onnotice = () => {};
  }, 30_000);
  afterEach(async () => { afterAutoWakeSnapshot.once = null; vi.unstubAllEnvs(); vi.restoreAllMocks(); await db.execute(sql`truncate companies cascade`); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  /** Records each wake the way the queue does, so later passes see it. */
  function wakeRecorder(companyId: string) {
    const calls: Array<{ agentId: string; input: Record<string, any> }> = [];
    const enqueueWakeup = vi.fn(async (agentId: string, input: Record<string, any>) => {
      calls.push({ agentId, input });
      const [row] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source: input.source,
        triggerDetail: input.triggerDetail, reason: input.reason, payload: input.payload,
        idempotencyKey: input.idempotencyKey, status: "queued" }).returning();
      return { id: row.id };
    });
    return { calls, enqueueWakeup };
  }

  async function fixture(options: {
    terminalStatus?: "todo" | "in_review"; reviewerStatus?: string; assigned?: boolean; quietMinutes?: number; dependents?: number;
    /** Give the reviewer a manager (`reportsTo`) in this status. */
    managerStatus?: string;
  } = {}) {
    const companyId = randomUUID(), developer = randomUUID(), reviewer = randomUUID(), manager = randomUUID();
    const prefix = `T${companyId.slice(0, 5).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Auto-wake", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    if (options.managerStatus) {
      await db.insert(agents).values({ id: manager, companyId, name: "CTO", role: "cto", status: options.managerStatus,
        adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    }
    await db.insert(agents).values([
      { id: developer, companyId, name: "Engineer", role: "engineer", status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      { id: reviewer, companyId, name: "Code Reviewer", role: "engineer", status: options.reviewerStatus ?? "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
        reportsTo: options.managerStatus ? manager : null },
    ]);
    const updatedAt = ago(options.quietMinutes ?? 10);
    const [terminal] = await db.insert(issues).values({ companyId, identifier: `${prefix}-1`, title: "Review the fix",
      status: options.terminalStatus ?? "in_review", assigneeAgentId: options.assigned === false ? null : reviewer,
      createdAt: updatedAt, updatedAt }).returning();
    const dependents = await db.insert(issues).values(Array.from({ length: options.dependents ?? 1 }, (_, index) => ({
      companyId, identifier: `${prefix}-${index + 2}`, title: `Blocked follow-up ${index + 1}`, status: "blocked",
      assigneeAgentId: developer, createdAt: updatedAt, updatedAt,
    }))).returning();
    await db.insert(issueRelations).values(dependents.map(dependent => ({ companyId, issueId: terminal.id,
      relatedIssueId: dependent.id, type: "blocks" as const })));
    return { companyId, developer, reviewer, manager, terminal, dependents };
  }

  const sweep = (f: Awaited<ReturnType<typeof fixture>>, enqueue: ReturnType<typeof wakeRecorder>["enqueueWakeup"], index = 0) =>
    wakeStrandedTerminalBlocker(db, enqueue as never, { companyId: f.companyId, blockedIssueId: f.dependents[index]!.id });
  const cards = async (companyId: string, terminalId: string) => (await attentionService(db).list(companyId, { userId: "board-user" }))
    .items.filter(item => item.subject.id === terminalId && ["blocker_attention", "review"].includes(item.sourceKind));
  /** The wake and its run ended `minutes` ago with the blocker unchanged. */
  const endWakes = (companyId: string, minutes: number) => db.update(agentWakeupRequests)
    .set({ status: "completed", requestedAt: ago(minutes + 1), finishedAt: ago(minutes), updatedAt: ago(minutes) })
    .where(eq(agentWakeupRequests.companyId, companyId));
  const activity = (companyId: string, action: string) => db.select().from(activityLog)
    .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, action)));

  it("waits out the quiet threshold, then wakes the owner once for every issue it blocks, and holds the card", async () => {
    const f = await fixture({ quietMinutes: 2, dependents: 3 });
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);

    const early = await sweep(f, enqueueWakeup);
    expect(calls).toHaveLength(0);
    // The real deadline (quiet since + 5 min) is registered, not a fixed interval.
    expect(early.retryAt).toBe(f.terminal.updatedAt.getTime() + 5 * MINUTE);
    expect(await cards(f.companyId, f.terminal.id)).toEqual([]);

    await db.update(issues).set({ updatedAt: ago(6) }).where(eq(issues.id, f.terminal.id));
    const passes = [];
    for (const index of [0, 1, 2, 0]) passes.push(await sweep(f, enqueueWakeup, index));
    expect(calls).toHaveLength(1);
    // The wake in flight makes the tree read as live; every blocked issue keeps
    // a re-check deadline so attempt 2 or exhaustion is still noticed.
    for (const pass of passes) expect(pass.retryAt).not.toBeNull();
    const fingerprint = `in_review.0.${f.reviewer}`;
    expect(calls[0]).toMatchObject({ agentId: f.reviewer, input: {
      reason: ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON,
      idempotencyKey: terminalBlockerAutoWakeKey(f.terminal.id, fingerprint, 1),
      issueStateGuard: { statuses: ["in_review"], assigneeAgentId: f.reviewer, statusVersion: 0 },
      contextSnapshot: { issueId: f.terminal.id, wakeReason: ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON,
        terminalBlockerStranded: { terminalIssueId: f.terminal.id, blockedIssueCount: 3, attempt: 1, maxAttempts: 2 } },
    } });
    expect(await activity(f.companyId, "issue.terminal_blocker_auto_wake")).toEqual([
      expect.objectContaining({ entityId: f.terminal.id, agentId: f.reviewer, details: expect.objectContaining({ attempt: 1 }) }),
    ]);
    // The wake is in flight: neither the blocker card nor the stalled-review card.
    expect(await cards(f.companyId, f.terminal.id)).toEqual([]);
  });

  it("withholds blocked issues the woken agent cannot read, including the parent fallback", async () => {
    const f = await fixture({ quietMinutes: 30, dependents: 2 });
    // The reviewer can read the blocker but not the private work waiting on it.
    await db.update(issues).set({ visibility: "private", title: "Secret acquisition" }).where(eq(issues.id, f.dependents[1]!.id));
    const [parent] = await db.insert(issues).values({ companyId: f.companyId, identifier: `${f.terminal.identifier}-P`,
      title: "Secret parent plan", status: "blocked", visibility: "private", assigneeAgentId: f.developer }).returning();
    await db.update(issues).set({ parentId: parent.id }).where(eq(issues.id, f.terminal.id));
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    await sweep(f, enqueueWakeup);
    expect(calls).toHaveLength(1);
    for (const field of ["payload", "contextSnapshot"] as const) {
      const text = JSON.stringify(calls[0]!.input[field]);
      expect(text).not.toContain("Secret acquisition");
      expect(text).not.toContain("Secret parent plan");
      expect(text).not.toContain(f.dependents[1]!.identifier);
      expect(text).not.toContain(parent.identifier);
    }
    const blocked = calls[0]!.input.contextSnapshot.terminalBlockerStranded.blockedIssues as Array<Record<string, unknown>>;
    expect(blocked).toEqual(expect.arrayContaining([
      { id: f.dependents[0]!.id, identifier: f.dependents[0]!.identifier, title: "Blocked follow-up 1" },
      { id: f.dependents[1]!.id, identifier: null, title: "A task you cannot read" },
      { id: parent.id, identifier: null, title: "A task you cannot read" },
    ]));
    expect(calls[0]!.input.contextSnapshot.terminalBlockerStranded.blockedIssueCount).toBe(3);
    expect(await activity(f.companyId, "issue.terminal_blocker_auto_wake")).toEqual([
      expect.objectContaining({ details: expect.objectContaining({ blockedIssuesWithheld: 2 }) }),
    ]);
  });

  /**
   * The real heartbeat queue on `owner`, with dispatch held (task_drain keeps
   * admission, stops before any claim), so admission is what is under test.
   */
  function realQueue(owner: Db) {
    const deps = createHeartbeatQueueTestDependencies(owner);
    deps.getAgent.mockImplementation(async (id: string) =>
      (await owner.select().from(agents).where(eq(agents.id, id)))[0] ?? null as never);
    deps.getSchedulingSuppression.mockResolvedValue({ suppressed: true, reason: "task_drain" });
    deps.instanceSettings.getExperimental.mockResolvedValue({} as never);
    const admission = createWakeQueue(owner, {
      resolveResponsibleUserId: async () => null,
      getRoutineEnv: async () => ({ routineId: null, env: null, responsibleUserId: null }),
      resolveSessionBeforeForWakeup: async () => null,
      wakeAdmissionHelpers: { filterZombieCoalesceTarget: deps.filterZombieCoalesceTarget,
        mergeCoalescedContextSnapshot, shouldDeferFollowupWakeForSameIssue, shouldQueueFollowupForRunningIssueWake },
      recovery: { escalateStrandedAssignedIssue: async () => undefined, escalateStrandedRecoveryIssueInPlace: async () => undefined },
    });
    deps.wakeQueue.preflightIssueWake.mockImplementation(admission.preflightIssueWake);
    deps.wakeQueue.admitIssueWake.mockImplementation(admission.admitIssueWake);
    return { deps, queue: createHeartbeatQueue(owner, deps) };
  }
  /** Real admission dispatches on behalf of the blocker's responsible user. */
  async function withResponsibleUser(f: Awaited<ReturnType<typeof fixture>>) {
    const userId = `owner-${f.companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@paperclip.test`,
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({
      companyId: f.companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner",
    }).onConflictDoNothing();
    await db.update(companies).set({ defaultResponsibleUserId: userId }).where(eq(companies.id, f.companyId));
    // Keep the quiet window: updatedAt is what the gate measures.
    await db.update(issues).set({ responsibleUserId: userId, updatedAt: f.terminal.updatedAt }).where(eq(issues.id, f.terminal.id));
  }
  /** Surface a real enqueue error in the test output; the sweep only logs it. */
  function surfacing(enqueue: (agentId: string, input: Record<string, any>) => Promise<unknown>) {
    const errors: string[] = [];
    const wrapped = async (agentId: string, input: Record<string, any>) => {
      try { return await enqueue(agentId, input); } catch (err) {
        errors.push(err instanceof Error ? `${err.name}: ${err.message}\n${err.stack}` : String(err)); throw err;
      }
    };
    return { errors, wrapped };
  }
  const wakeRows = (companyId: string) => db.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.reason, ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON)));

  it("admits one wake when concurrent sweeps reach the real queue's admission for the same attempt together", async () => {
    const f = await fixture({ quietMinutes: 30, dependents: 2 });
    await withResponsibleUser(f);
    const { queue, deps } = realQueue(db);
    const real = surfacing((agentId, input) => queue.enqueueWakeup(agentId, input as never));
    // Both sweeps pass the "already sent?" pre-check and enter the real
    // enqueue together. The blocker's issue row lock decides: the second
    // admission waits for the first, then sees its row and admits nothing.
    let release!: () => void;
    const bothArrived = new Promise<void>(resolve => { release = resolve; });
    const keys: string[] = [];
    const enqueueWakeup = vi.fn(async (agentId: string, input: Record<string, any>) => {
      keys.push(input.idempotencyKey);
      if (keys.length === 2) release();
      await bothArrived;
      return real.wrapped(agentId, input);
    });
    const results = await Promise.all([sweep(f, enqueueWakeup as never, 0), sweep(f, enqueueWakeup as never, 1)]);
    expect(real.errors).toEqual([]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    const rows = await wakeRows(f.companyId);
    expect(rows.map(row => row.idempotencyKey)).toEqual([keys[0]]);
    expect(rows[0]).toMatchObject({ agentId: f.reviewer, status: "queued" });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId))).toHaveLength(1);
    // The loser counts the attempt as admitted, not as a failed enqueue.
    expect(results.filter(result => result.woken)).toHaveLength(1);
    expect(results.filter(result => result.failed)).toHaveLength(0);
    for (const result of results) expect(result.retryAt).not.toBeNull();
    expect(await activity(f.companyId, "issue.terminal_blocker_auto_wake")).toHaveLength(1);
    expect(deps.executeRun).not.toHaveBeenCalled();
    // A later sweep for the same attempt is stopped by the queue, too.
    expect(await queue.enqueueWakeup(f.reviewer, { ...enqueueWakeup.mock.calls[0]![1] } as never)).toBeNull();
    expect(await wakeRows(f.companyId)).toHaveLength(1);
  });

  it("admits no wake for a blocker that moved on after the eligibility snapshot", async () => {
    // The sweep judges the blocker stranded at todo, then the owner picks it
    // up (todo -> in_progress) before the wake is sent. The guard must hold
    // the judged state, so the real queue drops the old attempt's wake.
    const f = await fixture({ terminalStatus: "todo", quietMinutes: 30 });
    await withResponsibleUser(f);
    const { queue, deps } = realQueue(db);
    const real = surfacing((agentId, input) => queue.enqueueWakeup(agentId, input as never));
    const enqueueWakeup = vi.fn(real.wrapped);
    afterAutoWakeSnapshot.once = async () => {
      await db.update(issues).set({ status: "in_progress", statusVersion: sql`${issues.statusVersion} + 1`, updatedAt: new Date() })
        .where(eq(issues.id, f.terminal.id));
    };
    const result = await sweep(f, enqueueWakeup as never);
    expect(afterAutoWakeSnapshot.once).toBeNull();
    expect(real.errors).toEqual([]);
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    expect(enqueueWakeup.mock.calls[0]![1]).toMatchObject({
      idempotencyKey: terminalBlockerAutoWakeKey(f.terminal.id, `todo.0.${f.reviewer}`, 1),
      issueStateGuard: { statuses: ["todo"], assigneeAgentId: f.reviewer, statusVersion: 0 },
      payload: { terminalBlockerStranded: { terminalIssueStatus: "todo" } },
    });
    expect(result).toMatchObject({ woken: false, failed: false });
    expect(await wakeRows(f.companyId)).toEqual([]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId))).toEqual([]);
    expect(await activity(f.companyId, "issue.terminal_blocker_auto_wake")).toEqual([]);
    expect(deps.executeRun).not.toHaveBeenCalled();
  });

  it("completes admission on a one-connection pool", async () => {
    // DATABASE_POOL_MAX=1 is supported. The sweep must hold no connection (lock
    // or transaction) while the enqueue needs one. This enqueue follows the
    // queue's admission contract on the same one-connection pool: its own
    // transaction, the issue row lock, the oncePerIdempotencyKey re-check, then
    // the insert. (The real queue is not used here: it resolves the run's
    // responsible user through the root pool inside that transaction, which
    // blocks on a one-connection pool for any issue wake, independent of this
    // sweep.)
    const f = await fixture({ quietMinutes: 30, dependents: 2 });
    const single = createDb(external ?? temporary!.connectionString, { maxConnections: 1 });
    single.$client.options.onnotice = () => {};
    try {
      const enqueueWakeup = vi.fn(async (agentId: string, input: Record<string, any>) => single.transaction(async (tx) => {
        await tx.execute(sql`select id from issues where id = ${input.payload.issueId} for update`);
        expect(input.issueStateGuard.oncePerIdempotencyKey).toBe(true);
        const [admitted] = await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.idempotencyKey, input.idempotencyKey)));
        if (admitted) return null;
        const [row] = await tx.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId, source: input.source,
          triggerDetail: input.triggerDetail, reason: input.reason, payload: input.payload,
          idempotencyKey: input.idempotencyKey, status: "queued" }).returning();
        return { id: row.id };
      }));
      const run = (index: number) => wakeStrandedTerminalBlocker(single, enqueueWakeup as never,
        { companyId: f.companyId, blockedIssueId: f.dependents[index]!.id });
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("sweep hung on a one-connection pool")), 15_000); });
      try {
        // Two sweeps for the same blocker share the single connection.
        const results = await Promise.race([Promise.all([run(0), run(1)]), timeout]);
        expect(results.filter(result => result.failed)).toHaveLength(0);
        expect(results.filter(result => result.woken)).toHaveLength(1);
      } finally { clearTimeout(timer); }
      expect(await wakeRows(f.companyId)).toHaveLength(1);
    } finally { await single.$client.end({ timeout: 1 }); }
  }, 30_000);

  it("retries once after the backoff, then gives the board a card that says so", async () => {
    const f = await fixture({ quietMinutes: 30 });
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    await sweep(f, enqueueWakeup);
    expect(calls).toHaveLength(1);

    // Attempt 1 ended five minutes ago with no progress: the backoff is 15 minutes.
    await endWakes(f.companyId, 5);
    const waiting = await sweep(f, enqueueWakeup);
    expect(calls).toHaveLength(1);
    expect(waiting.retryAt).toBeGreaterThan(Date.now() + 9 * MINUTE);
    expect(await cards(f.companyId, f.terminal.id)).toEqual([]);

    await endWakes(f.companyId, 16);
    await sweep(f, enqueueWakeup);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.input.idempotencyKey).toBe(terminalBlockerAutoWakeKey(f.terminal.id, `in_review.0.${f.reviewer}`, 2));

    await endWakes(f.companyId, 1);
    const exhausted = await sweep(f, enqueueWakeup);
    await sweep(f, enqueueWakeup);
    expect(calls).toHaveLength(2);
    expect(exhausted).toMatchObject({ exhausted: true, retryAt: null });
    expect(await activity(f.companyId, "issue.terminal_blocker_auto_wake_exhausted")).toHaveLength(1);
    const shown = await cards(f.companyId, f.terminal.id);
    expect(shown.map(card => card.sourceKind).sort()).toEqual(["blocker_attention", "review"]);
    for (const card of shown) expect(card.whyNow).toMatch(/^Auto-woke Code Reviewer 2×, no progress\./);
  });

  it("starts fresh attempts when the blocker moves on", async () => {
    const f = await fixture({ quietMinutes: 30 });
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    await sweep(f, enqueueWakeup);
    await endWakes(f.companyId, 16);
    await db.update(issues).set({ status: "todo", statusVersion: 1, updatedAt: ago(6) }).where(eq(issues.id, f.terminal.id));
    await sweep(f, enqueueWakeup);
    expect(calls.map(call => call.input.idempotencyKey)).toEqual([
      terminalBlockerAutoWakeKey(f.terminal.id, `in_review.0.${f.reviewer}`, 1),
      terminalBlockerAutoWakeKey(f.terminal.id, `todo.1.${f.reviewer}`, 1),
    ]);
  });

  it.each([
    ["a paused agent", { reviewerStatus: "paused" }],
    ["an errored agent", { reviewerStatus: "error" }],
    ["an unassigned blocker", { assigned: false, terminalStatus: "todo" as const }],
  ])("shows the card right away and sends no wake for %s", async (_label, options) => {
    const f = await fixture(options);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    expect(await sweep(f, enqueueWakeup)).toMatchObject({ woken: false, retryAt: null });
    expect(calls).toHaveLength(0);
    expect((await cards(f.companyId, f.terminal.id)).map(card => card.sourceKind)).toContain("blocker_attention");
  });

  it("does nothing while a run for the blocker is queued", async () => {
    const f = await fixture();
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.reviewer, status: "queued",
      contextSnapshot: { issueId: f.terminal.id } });
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    expect((await sweep(f, enqueueWakeup)).woken).toBe(false);
    expect(calls).toHaveLength(0);
    expect(await cards(f.companyId, f.terminal.id)).toEqual([]);
  });

  it("stops holding the card when a due wake never ran", async () => {
    // No sweep reached this blocker (for example every dependent is user-owned).
    const f = await fixture({ quietMinutes: 30 });
    const state = (await loadTerminalBlockerAutoWakeStates(db, f.companyId, [f.terminal.id])).get(f.terminal.id);
    expect(state).toMatchObject({ kind: "pending", attempt: 1, overdue: true });
    const shown = await cards(f.companyId, f.terminal.id);
    expect(shown.find(card => card.sourceKind === "blocker_attention")?.whyNow).toMatch(/^Auto-wake of Code Reviewer is overdue\./);
  });

  it("agrees with decision retention: no keep while auto-wake holds the review card", async () => {
    const f = await fixture({ quietMinutes: 2 });
    const authActor = { type: "board" as const, source: "local_implicit" as const, userId: "board-user", companyIds: [f.companyId], isInstanceAdmin: true };
    const actor = { actorType: "user" as const, actorId: "board-user", agentId: null, userId: "board-user", runId: null, agentApiKeyId: null, responsibleUserId: "board-user" };
    const keep = () => decisionRetentionService(db).setKeep({ companyId: f.companyId, sourceKind: "review", sourceId: f.terminal.id,
      keep: true, authActor, actor });
    await expect(keep()).rejects.toMatchObject({ status: 404 });
    await db.update(issues).set({ updatedAt: ago(30) }).where(eq(issues.id, f.terminal.id));
    await expect(keep()).resolves.toMatchObject({ keep: true });
  });

  it("runs from the recovery sweep's per-blocked-issue pass and registers the next deadline", async () => {
    const f = await fixture();
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    const deadlines: number[] = [];
    await recoveryService(db, { enqueueWakeup: enqueueWakeup as never }).reconcileResolvedDependencyWakeBackstop({
      companyId: f.companyId, issueId: f.dependents[0]!.id, onDeferredDeadline: at => deadlines.push(at) });
    expect(calls.filter(call => call.input.reason === ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON)).toHaveLength(1);
    expect(deadlines.length).toBeGreaterThan(0);
  });

  // APP-2066: a stalled agent-owned blocker goes to the owner's manager, not the board.
  describe("manager routing", () => {
    const blockerCard = async (companyId: string, terminalId: string) =>
      (await cards(companyId, terminalId)).filter(card => card.sourceKind === "blocker_attention");
    const summaryCount = async (companyId: string) =>
      (await attentionService(db).list(companyId, { userId: "board-user", summaryOnly: true })).countsBySourceKind.blocker_attention ?? 0;

    it("wakes the manager once when owner auto-wake is exhausted, and keeps the card off the board", async () => {
      const f = await fixture({ quietMinutes: 30, managerStatus: "idle", dependents: 2 });
      const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
      await sweep(f, enqueueWakeup);
      await endWakes(f.companyId, 16);
      await sweep(f, enqueueWakeup);
      await endWakes(f.companyId, 1);
      expect(calls.map(call => call.agentId)).toEqual([f.reviewer, f.reviewer]);

      const fingerprint = `in_review.0.${f.reviewer}`;
      const escalated = await sweep(f, enqueueWakeup);
      expect(escalated).toMatchObject({ exhausted: true, escalated: true, failed: false });
      expect(calls).toHaveLength(3);
      expect(calls[2]).toMatchObject({ agentId: f.manager, input: {
        reason: ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON,
        idempotencyKey: terminalBlockerManagerWakeKey(f.terminal.id, fingerprint),
        issueStateGuard: { statuses: ["in_review"], assigneeAgentId: f.reviewer, statusVersion: 0, oncePerIdempotencyKey: true },
        contextSnapshot: { issueId: f.terminal.id, terminalBlockerStranded: { terminalIssueId: f.terminal.id, blockedIssueCount: 2,
          escalation: { ownerAgentId: f.reviewer, ownerAgentName: "Code Reviewer", cause: "auto_wake_exhausted", ownerWakeAttempts: 2 } } },
      } });
      expect(await activity(f.companyId, "issue.terminal_blocker_manager_escalation")).toEqual([
        expect.objectContaining({ entityId: f.terminal.id, agentId: f.manager }),
      ]);

      // Every other blocked issue, on every later pass (wake still queued or ended), adds nothing.
      await sweep(f, enqueueWakeup, 1);
      await endWakes(f.companyId, 1);
      await sweep(f, enqueueWakeup, 0);
      await sweep(f, enqueueWakeup, 1);
      expect(calls).toHaveLength(3);
      // The manager wake is not an owner attempt.
      expect((await loadTerminalBlockerAutoWakeStates(db, f.companyId, [f.terminal.id])).get(f.terminal.id))
        .toMatchObject({ kind: "exhausted", attempts: 2 });

      expect(await blockerCard(f.companyId, f.terminal.id)).toEqual([]);
      expect(await summaryCount(f.companyId)).toBe(0);
    });

    it("wakes the manager right away when the owner cannot take a wake", async () => {
      const f = await fixture({ quietMinutes: 30, managerStatus: "idle", reviewerStatus: "paused" });
      const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
      expect(await sweep(f, enqueueWakeup)).toMatchObject({ woken: false, escalated: true });
      expect(calls).toEqual([expect.objectContaining({ agentId: f.manager, input: expect.objectContaining({
        payload: expect.objectContaining({ terminalBlockerStranded: expect.objectContaining({
          escalation: expect.objectContaining({ cause: "agent_unavailable", ownerWakeAttempts: 0 }) }) }),
      }) })]);
      await sweep(f, enqueueWakeup);
      expect(calls).toHaveLength(1);
      expect(await blockerCard(f.companyId, f.terminal.id)).toEqual([]);
    });

    it("wakes the manager again for a new stall after the blocker moves on", async () => {
      const f = await fixture({ quietMinutes: 30, managerStatus: "idle", reviewerStatus: "paused" });
      const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
      await sweep(f, enqueueWakeup);
      await endWakes(f.companyId, 16);
      await db.update(issues).set({ status: "todo", statusVersion: 1, updatedAt: ago(30) }).where(eq(issues.id, f.terminal.id));
      await sweep(f, enqueueWakeup);
      expect(calls.map(call => call.input.idempotencyKey)).toEqual([
        terminalBlockerManagerWakeKey(f.terminal.id, `in_review.0.${f.reviewer}`),
        terminalBlockerManagerWakeKey(f.terminal.id, `todo.1.${f.reviewer}`),
      ]);
    });

    it.each([["paused", "paused"], ["terminated", "terminated"]])(
      "keeps the board card when the manager is %s", async (_label, managerStatus) => {
        const f = await fixture({ quietMinutes: 30, managerStatus, reviewerStatus: "paused" });
        const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
        expect(await sweep(f, enqueueWakeup)).toMatchObject({ escalated: false });
        expect(calls).toHaveLength(0);
        expect(await blockerCard(f.companyId, f.terminal.id)).toHaveLength(1);
        expect(await summaryCount(f.companyId)).toBe(1);
      });

    it("agrees with decision retention: no keep for a blocker routed to the manager", async () => {
      // The terminal blocker is itself the blocked issue the card names.
      const f = await fixture({ quietMinutes: 30, managerStatus: "idle", reviewerStatus: "paused" });
      await db.update(issues).set({ status: "blocked", updatedAt: ago(30) }).where(eq(issues.id, f.terminal.id));
      const authActor = { type: "board" as const, source: "local_implicit" as const, userId: "board-user", companyIds: [f.companyId], isInstanceAdmin: true };
      const actor = { actorType: "user" as const, actorId: "board-user", agentId: null, userId: "board-user", runId: null, agentApiKeyId: null, responsibleUserId: "board-user" };
      const keep = () => decisionRetentionService(db).setKeep({ companyId: f.companyId, sourceKind: "blocker_attention",
        sourceId: f.terminal.id, keep: true, authActor, actor });
      await expect(keep()).rejects.toMatchObject({ status: 404 });
      await db.update(agents).set({ reportsTo: null }).where(eq(agents.id, f.reviewer));
      // Without a manager the board gets the card, and the keep with it.
      expect(await blockerCard(f.companyId, f.terminal.id)).toHaveLength(1);
      await expect(keep()).resolves.toMatchObject({ keep: true });
    });

    // APP-5695: bounded manager-escalation SLA on top of APP-2066.
    it("keeps a manager-escalated root hidden during the SLA window, surfaces 1 collapsed card after expiry, and re-suppresses on progress or reassignment", async () => {
      const f = await fixture({ quietMinutes: 30, managerStatus: "idle", dependents: 1 });
      const transitionAt = new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 60_000);
      // Build a 3-hop chain with intermediate board unblockDescriptors behind the agent-owned root.
      const [release] = await db.insert(issues).values({
        companyId: f.companyId, identifier: `${f.terminal.identifier}-R`, title: "Release child", status: "blocked",
        assigneeAgentId: f.developer, unblockDescriptor: { owner: "board", action: "Unblock release" },
        blockedTransitionAt: transitionAt, createdAt: ago(30), updatedAt: ago(30),
      }).returning();
      const [verify] = await db.insert(issues).values({
        companyId: f.companyId, identifier: `${f.terminal.identifier}-V`, title: "Verify child", status: "blocked",
        assigneeAgentId: f.developer, unblockDescriptor: { owner: "board", action: "Unblock verify" },
        blockedTransitionAt: transitionAt, createdAt: ago(30), updatedAt: ago(30),
      }).returning();
      await db.update(issues).set({
        unblockDescriptor: { owner: "board", action: "Unblock build" }, blockedTransitionAt: transitionAt,
      }).where(eq(issues.id, f.dependents[0]!.id));
      await db.insert(issueRelations).values([
        { companyId: f.companyId, issueId: f.dependents[0]!.id, relatedIssueId: release!.id, type: "blocks" },
        { companyId: f.companyId, issueId: release!.id, relatedIssueId: verify!.id, type: "blocks" },
      ]);

      const { enqueueWakeup } = wakeRecorder(f.companyId);
      await sweep(f, enqueueWakeup);
      await endWakes(f.companyId, 16);
      await sweep(f, enqueueWakeup);
      await endWakes(f.companyId, 1);
      const escalated = await sweep(f, enqueueWakeup);
      expect(escalated).toMatchObject({ exhausted: true, escalated: true });
      await endWakes(f.companyId, 1);

      // Within the 24h SLA: stays hidden in both full feed and summaryOnly (and intermediate cards are suppressed).
      expect(await blockerCard(f.companyId, f.terminal.id)).toEqual([]);
      expect((await attentionService(db).list(f.companyId, { userId: "board-user" }))
        .items.filter(item => item.sourceKind === "blocker_attention")).toEqual([]);
      expect(await summaryCount(f.companyId)).toBe(0);

      // After 25h on the same stall fingerprint with no live run: surfaces 1 collapsed card naming Blocks 3 tasks and age.
      const backdated = new Date(Date.now() - 25 * 60 * MINUTE);
      await db.update(activityLog).set({ createdAt: backdated }).where(and(
        eq(activityLog.companyId, f.companyId),
        eq(activityLog.entityId, f.terminal.id),
        eq(activityLog.action, "issue.terminal_blocker_manager_escalation"),
      ));

      const expiredFeed = await attentionService(db).list(f.companyId, { userId: "board-user" });
      const expiredCards = expiredFeed.items.filter(item => item.sourceKind === "blocker_attention");
      expect(expiredCards).toHaveLength(1);
      expect(expiredCards[0]).toMatchObject({
        dedupKey: `blocker:${f.terminal.id}`,
        subject: { id: f.terminal.id },
        detail: { kind: "blocker", blockedTaskCount: 3 },
      });
      expect(expiredCards[0]!.whyNow).toContain("Manager escalation (CTO) unresolved for 25h.");
      expect(expiredCards[0]!.whyNow).toContain("Blocks 3 tasks");

      const expiredSummary = await attentionService(db).list(f.companyId, { userId: "board-user", summaryOnly: true });
      expect(expiredSummary.countsBySourceKind.blocker_attention).toBe(1);
      expect(expiredSummary.items.find(item => item.dedupKey === `blocker:${f.terminal.id}`)?.whyNow)
        .toContain("Blocks 3 tasks");

      // Custom PAPERCLIP_BLOCKER_MANAGER_ESCALATION_SLA_MS overrides the default window.
      vi.stubEnv("PAPERCLIP_BLOCKER_MANAGER_ESCALATION_SLA_MS", String(48 * 60 * MINUTE));
      expect(await blockerCard(f.companyId, f.terminal.id)).toEqual([]);
      expect(await summaryCount(f.companyId)).toBe(0);
      vi.unstubAllEnvs();

      // Active run on the root re-suppresses immediately even past SLA.
      const [liveRun] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId, agentId: f.manager, status: "running",
        contextSnapshot: { issueId: f.terminal.id },
      }).returning();
      expect(await blockerCard(f.companyId, f.terminal.id)).toEqual([]);
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: ago(1), updatedAt: ago(1) })
        .where(eq(heartbeatRuns.id, liveRun!.id));
      expect(await blockerCard(f.companyId, f.terminal.id)).toHaveLength(1);

      // Reassignment to another agent with a reachable manager changes the stall fingerprint and re-suppresses immediately.
      const replacementOwner = randomUUID();
      await db.insert(agents).values({
        id: replacementOwner, companyId: f.companyId, name: "Engineer 2", role: "engineer", status: "idle",
        adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {}, reportsTo: f.manager,
      });
      await db.update(issues).set({ assigneeAgentId: replacementOwner, statusVersion: 1, updatedAt: ago(30) })
        .where(eq(issues.id, f.terminal.id));
      expect(await blockerCard(f.companyId, f.terminal.id)).toEqual([]);
      expect(await summaryCount(f.companyId)).toBe(0);
    });

    // APP-2322: walk up the reportsTo chain when the direct manager is uninvokable.
    it("walks up reportsTo past a paused direct manager to the next invokable manager, and falls back to board when none remain", async () => {
      const f = await fixture({ terminalStatus: "todo", quietMinutes: 30, managerStatus: "paused", dependents: 2 });
      const grandManager = randomUUID();
      await db.insert(agents).values({
        id: grandManager, companyId: f.companyId, name: "CEO", role: "ceo", status: "idle",
        adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {}, reportsTo: null,
      });
      await db.update(agents).set({ reportsTo: grandManager }).where(eq(agents.id, f.manager));

      const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
      // Exhaust both owner auto-wakes on the todo blocker.
      await sweep(f, enqueueWakeup);
      await endWakes(f.companyId, 16);
      await sweep(f, enqueueWakeup);
      await endWakes(f.companyId, 1);

      const escalated = await sweep(f, enqueueWakeup, 0);
      expect(escalated).toMatchObject({ exhausted: true, escalated: true, failed: false });
      expect(calls).toHaveLength(3);
      expect(calls[2]!.agentId).toBe(grandManager);
      expect(calls[2]!.input.idempotencyKey).toBe(terminalBlockerManagerWakeKey(f.terminal.id, `todo.0.${f.reviewer}`));
      expect(await blockerCard(f.companyId, f.terminal.id)).toEqual([]);
      expect(await summaryCount(f.companyId)).toBe(0);

      // Repeated sweeps and other blocked issues do not re-wake grandManager.
      await sweep(f, enqueueWakeup, 1);
      await endWakes(f.companyId, 1);
      await sweep(f, enqueueWakeup, 0);
      expect(calls).toHaveLength(3);

      // When every manager in the chain becomes paused, the board card returns immediately.
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, grandManager));
      expect(await blockerCard(f.companyId, f.terminal.id)).toHaveLength(1);
      expect(await summaryCount(f.companyId)).toBe(1);
    });

    // APP-2322: non-assignee manager escalation runs pass run-dispatch staleness without
    // taking the blocker's execution lock, drop when the blocker moves on, and never block
    // subsequent wakes for a reassigned owner.
    it.each(["todo", "in_review"] as const)(
      "dispatches a verified manager escalation wake on a %s blocker without taking executionRunId, and cancels if the blocker moves on",
      async (terminalStatus) => {
        const f = await fixture({ terminalStatus, quietMinutes: 30, managerStatus: "idle", reviewerStatus: "paused" });
        await withResponsibleUser(f);
        if (terminalStatus === "in_review") {
          await db.update(issues).set({
            executionState: {
              status: "pending",
              currentStageId: randomUUID(),
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: f.reviewer },
              returnAssignee: { type: "agent", agentId: f.developer },
              reviewRequest: null,
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
            updatedAt: f.terminal.updatedAt,
          }).where(eq(issues.id, f.terminal.id));
        }

        const { queue } = realQueue(db);
        const real = surfacing((agentId, input) => queue.enqueueWakeup(agentId, input as never));
        const escalated = await sweep(f, real.wrapped as never);
        expect(real.errors).toEqual([]);
        expect(escalated).toMatchObject({ escalated: true, failed: false });

        const [managerRun] = await db.select().from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, f.companyId),
          eq(heartbeatRuns.agentId, f.manager),
        ));
        expect(managerRun).toBeDefined();
        expect(managerRun!.status).toBe("queued");

        // Blocker stays assigned to the owner with no execution lock or checkout.
        const [blockerBefore] = await db.select().from(issues).where(eq(issues.id, f.terminal.id));
        expect(blockerBefore).toMatchObject({
          assigneeAgentId: f.reviewer,
          executionRunId: null,
          checkoutRunId: null,
        });

        const dispatch = createPostgresRunDispatchAdapter(db);
        // Real pre-dispatch staleness check must NOT cancel the verified manager wake
        // with issue_assignee_changed or issue_review_participant_changed.
        expect(await dispatch.cancelStaleQueuedRun({
          runId: managerRun!.id,
          companyId: f.companyId,
          expectedStatus: "queued",
          now: new Date(),
        })).toEqual({ outcome: "not_stale" });

        // Simulate the manager run moving to running without holding issues.executionRunId,
        // then reassigning the blocker to a new engineer: enqueueWakeup for the new engineer
        // must NOT retroactively adopt the manager run onto issues.executionRunId.
        await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date() }).where(eq(heartbeatRuns.id, managerRun!.id));
        const newOwner = randomUUID();
        await db.insert(agents).values({
          id: newOwner, companyId: f.companyId, name: "Engineer 2", role: "engineer", status: "idle",
          adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {}, reportsTo: f.manager,
        });
        await db.update(issues).set({
          status: "todo",
          assigneeAgentId: newOwner,
          statusVersion: 1,
          executionState: null,
        }).where(eq(issues.id, f.terminal.id));
        const newOwnerRun = await queue.enqueueWakeup(newOwner, {
          source: "assignment",
          triggerDetail: "system",
          reason: "issue_assigned",
          payload: { issueId: f.terminal.id },
          contextSnapshot: { issueId: f.terminal.id, wakeReason: "issue_assigned" },
        });
        expect(newOwnerRun).not.toBeNull();
        const [blockerAfterReassign] = await db.select().from(issues).where(eq(issues.id, f.terminal.id));
        expect(blockerAfterReassign!.executionRunId).toBeNull();
        expect(blockerAfterReassign!.assigneeAgentId).toBe(newOwner);

        // If a queued manager wake sees the blocker move on (even reassigned TO the manager)
        // before it starts, cancelStaleQueuedRun drops it cleanly.
        const [staleWake] = await db.insert(agentWakeupRequests).values({
          companyId: f.companyId,
          agentId: f.manager,
          source: "automation",
          triggerDetail: "system",
          reason: ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON,
          requestedByActorType: "system",
          requestedByActorId: "issue-terminal-blocker-auto-wake",
          payload: { issueId: f.terminal.id },
          idempotencyKey: terminalBlockerManagerWakeKey(f.terminal.id, `${terminalStatus}.0.${f.reviewer}`),
          status: "queued",
        }).returning();
        const [staleRun] = await db.insert(heartbeatRuns).values({
          companyId: f.companyId,
          agentId: f.manager,
          status: "queued",
          wakeupRequestId: staleWake!.id,
          contextSnapshot: {
            issueId: f.terminal.id,
            wakeReason: ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON,
            terminalBlockerStranded: {
              terminalIssueId: f.terminal.id,
              escalation: { ownerAgentId: f.reviewer, cause: "agent_unavailable", ownerWakeAttempts: 0 },
            },
          },
        }).returning();
        await db.update(agentWakeupRequests).set({ runId: staleRun!.id }).where(eq(agentWakeupRequests.id, staleWake!.id));
        await db.update(issues).set({ assigneeAgentId: f.manager, statusVersion: 2 }).where(eq(issues.id, f.terminal.id));
        expect(await dispatch.cancelStaleQueuedRun({
          runId: staleRun!.id,
          companyId: f.companyId,
          expectedStatus: "queued",
          now: new Date(),
        })).toMatchObject({ outcome: "cancelled", errorCode: "issue_assignee_changed" });
      },
    );

    it("authorizes already-queued previous-release manager wakes and rejects spoofed non-assignee wakes", async () => {
      const f = await fixture({ terminalStatus: "todo", quietMinutes: 30, managerStatus: "idle", reviewerStatus: "paused" });
      const dispatch = createPostgresRunDispatchAdapter(db);

      // Previous-release queued manager wake (pre-APP-2322 receipt shape, no extra fields).
      const [legacyWake] = await db.insert(agentWakeupRequests).values({
        companyId: f.companyId,
        agentId: f.manager,
        source: "automation",
        triggerDetail: "system",
        reason: ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON,
        requestedByActorType: "system",
        requestedByActorId: "issue-terminal-blocker-auto-wake",
        payload: { issueId: f.terminal.id },
        idempotencyKey: terminalBlockerManagerWakeKey(f.terminal.id, `todo.0.${f.reviewer}`),
        status: "queued",
      }).returning();
      const [legacyRun] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId,
        agentId: f.manager,
        status: "queued",
        wakeupRequestId: legacyWake!.id,
        contextSnapshot: {
          issueId: f.terminal.id,
          wakeReason: ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON,
          terminalBlockerStranded: {
            terminalIssueId: f.terminal.id,
            escalation: { ownerAgentId: f.reviewer, cause: "auto_wake_exhausted", ownerWakeAttempts: 2 },
          },
        },
      }).returning();
      await db.update(agentWakeupRequests).set({ runId: legacyRun!.id }).where(eq(agentWakeupRequests.id, legacyWake!.id));
      expect(await dispatch.cancelStaleQueuedRun({
        runId: legacyRun!.id,
        companyId: f.companyId,
        expectedStatus: "queued",
        now: new Date(),
      })).toEqual({ outcome: "not_stale" });

      // Spoofed wake without a valid system manager receipt is cancelled as issue_assignee_changed.
      const [spoofedRun] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId,
        agentId: f.manager,
        status: "queued",
        wakeupRequestId: null,
        contextSnapshot: {
          issueId: f.terminal.id,
          wakeReason: ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON,
          terminalBlockerStranded: {
            terminalIssueId: f.terminal.id,
            escalation: { ownerAgentId: f.reviewer, cause: "auto_wake_exhausted", ownerWakeAttempts: 2 },
          },
        },
      }).returning();
      expect(await dispatch.cancelStaleQueuedRun({
        runId: spoofedRun!.id,
        companyId: f.companyId,
        expectedStatus: "queued",
        now: new Date(),
      })).toMatchObject({ outcome: "cancelled", errorCode: "issue_assignee_changed" });
    });
  });
});

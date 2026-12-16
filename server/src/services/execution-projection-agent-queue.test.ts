import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issueRecoveryActions, issueRelations, issues } from "@paperclipai/db";
import { ISSUE_BLOCKER_CANCELLED_WAKE_REASON, ISSUE_BLOCKER_STALLED_WAKE_REASON } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { executionProjectionsForRuns } from "./execution-projection.js";
import { agentQueuedRunLine, agentQueueLinesForRuns, clearAgentQueueLineCache, queuedRunDispatchFacts, worktreeExecutionCutoff } from "./heartbeat/queued-run-line.js";
import { listUndispatchedQueuedRuns } from "./queued-run-dispatch-liveness.js";
import { queuedRunDispatchClass } from "./heartbeat/queued-run-dispatch-order.js";
import { agentRecoveryQueueIsFull } from "./recovery-queue-admission.js";
import { issueService } from "./issues.js";

const support = await getEmbeddedPostgresTestSupport();
const now = new Date("2026-11-13T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

(support.supported ? describe : describe.skip)("execution projection: waiting behind the agent's limit", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-queue-projection-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => { await database?.cleanup(); });
  beforeEach(() => clearAgentQueueLineCache());

  async function fixture(options: { maxConcurrentRuns: number; running: number }) {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Queue test", issuePrefix: `Q${companyId.slice(0, 8)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Codie", adapterType: "claude_local",
      runtimeConfig: { heartbeat: { maxConcurrentRuns: options.maxConcurrentRuns } } });
    for (let index = 0; index < options.running; index += 1) {
      await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running",
        startedAt: minutesAgo(90), createdAt: minutesAgo(90) });
    }
    async function queue(input: { priority: "critical" | "high" | "medium" | "low"; createdMinutesAgo: number; wakeReason?: string }) {
      const issueId = randomUUID(), runId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, title: `Task ${input.priority}`, assigneeAgentId: agentId,
        status: "in_progress", priority: input.priority });
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "queued", issueId,
        createdAt: minutesAgo(input.createdMinutesAgo),
        contextSnapshot: { issueId, ...(input.wakeReason ? { wakeReason: input.wakeReason } : {}) } });
      return runId;
    }
    return { companyId, agentId, queue };
  }

  it("names the agent, its limit and each run's place in the order dispatch starts them", async () => {
    const f = await fixture({ maxConcurrentRuns: 2, running: 2 });
    // Created oldest first, but dispatch starts by severity first, then a person's retry ahead of older same-priority work.
    const lowOld = await f.queue({ priority: "low", createdMinutesAgo: 30 });
    const medium = await f.queue({ priority: "medium", createdMinutesAgo: 20 });
    const critical = await f.queue({ priority: "critical", createdMinutesAgo: 10 });
    const personRetry = await f.queue({ priority: "low", createdMinutesAgo: 5, wakeReason: "task_retry" });

    const projections = await executionProjectionsForRuns(db, f.companyId, [lowOld, medium, critical, personRetry], now);
    const queueOf = (runId: string) => projections.get(runId)?.agentQueue;
    expect(projections.get(critical)).toMatchObject({
      phase: "queued",
      label: "Waiting for Codie",
      cause: "agent_at_capacity",
      agentQueue: { agentId: f.agentId, agentName: "Codie", maxConcurrentRuns: 2, runningCount: 2, position: 1, queuedCount: 4 },
    });
    expect([critical, medium, personRetry, lowOld].map(runId => queueOf(runId)?.position)).toEqual([1, 2, 3, 4]);

    // The position is the dispatch line itself, not a client-side sort.
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(await agentQueuedRunLine(db, issueService(db), agent!, now)).toEqual([critical, medium, personRetry, lowOld]);
  });

  it("uses persisted starts for an aged recovery at the admission cap and frees a place when it starts", async () => {
    const f = await fixture({ maxConcurrentRuns: 1, running: 1 });
    const oldest = await f.queue({ priority: "low", createdMinutesAgo: 180, wakeReason: "issue_continuation_needed" });
    for (const age of [150, 120]) {
      await f.queue({ priority: "medium", createdMinutesAgo: age, wakeReason: "issue_recovery_action_restored" });
    }
    const high = await f.queue({ priority: "high", createdMinutesAgo: 1, wakeReason: "issue_assigned" });
    expect(await agentRecoveryQueueIsFull(db, f.companyId, f.agentId)).toBe(true);

    // Two completed starts and the running one came after the low wake joined.
    // A newer recovery start used the ordinary share but did not serve the oldest wake.
    for (const [age, wakeReason] of [[110, "issue_assigned"], [100, "issue_continuation_needed"]] as const) {
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "succeeded",
        createdAt: minutesAgo(age + 1), startedAt: minutesAgo(age), finishedAt: minutesAgo(age - 1),
        contextSnapshot: { wakeReason } });
    }
    const projections = await executionProjectionsForRuns(db, f.companyId, [oldest, high], now);
    expect(projections.get(oldest)?.agentQueue?.position).toBe(1);
    expect(projections.get(high)?.agentQueue?.position).toBe(2);

    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: now })
      .where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.status, "running")));
    await db.update(heartbeatRuns).set({ status: "running", startedAt: now }).where(eq(heartbeatRuns.id, oldest));
    expect(await agentRecoveryQueueIsFull(db, f.companyId, f.agentId)).toBe(false);
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect((await agentQueuedRunLine(db, issueService(db), agent!, now))[0]).toBe(high);
  });

  it("uses persisted starts to promote a 7h-old low assignment ahead of high work on the 6th start", async () => {
    const f = await fixture({ maxConcurrentRuns: 1, running: 1 });
    const starvingLow = await f.queue({ priority: "low", createdMinutesAgo: 7 * 60, wakeReason: "issue_assigned" });
    const high = await f.queue({ priority: "high", createdMinutesAgo: 1, wakeReason: "issue_assigned" });

    // Four completed starts plus the running one (5 starts total) came after the low assignment joined.
    for (const age of [160, 140, 120, 100]) {
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "succeeded",
        createdAt: minutesAgo(age + 1), startedAt: minutesAgo(age), finishedAt: minutesAgo(age - 1),
        contextSnapshot: { wakeReason: "issue_assigned" } });
    }
    const projections = await executionProjectionsForRuns(db, f.companyId, [starvingLow, high], now);
    expect(projections.get(starvingLow)?.agentQueue?.position).toBe(1);
    expect(projections.get(high)?.agentQueue?.position).toBe(2);

    // Once the starving low run starts, the counter resets and high returns to position 1.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: now })
      .where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.status, "running")));
    await db.update(heartbeatRuns).set({ status: "running", startedAt: now }).where(eq(heartbeatRuns.id, starvingLow));
    const youngerLow = await f.queue({ priority: "low", createdMinutesAgo: 6 * 60 + 30, wakeReason: "issue_assigned" });
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(await agentQueuedRunLine(db, issueService(db), agent!, now)).toEqual([high, youngerLow]);
  });

  it("does not claim a run waits on the limit while the agent has a free slot", async () => {
    const f = await fixture({ maxConcurrentRuns: 3, running: 2 });
    const runId = await f.queue({ priority: "high", createdMinutesAgo: 5 });
    const projection = (await executionProjectionsForRuns(db, f.companyId, [runId], now)).get(runId);
    expect(projection).toMatchObject({ phase: "queued", label: "Queued", cause: null });
    expect(projection?.agentQueue).toBeUndefined();

    // Once the limit is full the same run explains the wait.
    await db.update(agents).set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 2 } } }).where(eq(agents.id, f.agentId));
    expect((await executionProjectionsForRuns(db, f.companyId, [runId], now)).get(runId)).toMatchObject({
      label: "Waiting for Codie",
      agentQueue: { maxConcurrentRuns: 2, concurrencyConfigurable: true, runningCount: 2, position: 1, queuedCount: 1 },
    });
  });

  it("reports the provider's fixed limit for a queued Dot run", async () => {
    const f = await fixture({ maxConcurrentRuns: 20, running: 1 });
    await db.update(agents).set({ name: "Dot", adapterType: "paperclip_runner", adapterConfig: { provider: "openai_dot" } })
      .where(eq(agents.id, f.agentId));
    const runId = await f.queue({ priority: "medium", createdMinutesAgo: 1 });

    const projection = (await executionProjectionsForRuns(db, f.companyId, [runId], now)).get(runId);
    expect(projection?.agentQueue).toMatchObject({ maxConcurrentRuns: 1, concurrencyConfigurable: false, position: 1 });
  });

  it("names the routine's open execution that holds a queued routine task, before the agent's limit", async () => {
    const f = await fixture({ maxConcurrentRuns: 20, running: 0 });
    const routineId = randomUUID();
    const holderIssueId = randomUUID(), holderRunId = randomUUID();
    const waitingIssueId = randomUUID(), waitingRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: holderRunId, companyId: f.companyId, agentId: f.agentId, status: "running",
      startedAt: minutesAgo(18), createdAt: minutesAgo(30), issueId: holderIssueId, contextSnapshot: { issueId: holderIssueId } });
    await db.insert(issues).values([
      { id: holderIssueId, companyId: f.companyId, identifier: "Q-3093", title: "Nightly test gardening", status: "in_progress",
        assigneeAgentId: f.agentId, originKind: "routine_execution", originId: routineId, executionRunId: holderRunId },
      { id: waitingIssueId, companyId: f.companyId, identifier: "Q-3636", title: "Nightly test gardening", status: "in_progress",
        assigneeAgentId: f.agentId, originKind: "routine_execution", originId: routineId },
    ]);
    await db.insert(heartbeatRuns).values({ id: waitingRunId, companyId: f.companyId, agentId: f.agentId, status: "queued",
      createdAt: minutesAgo(8), issueId: waitingIssueId, contextSnapshot: { issueId: waitingIssueId } });

    expect((await executionProjectionsForRuns(db, f.companyId, [waitingRunId], now)).get(waitingRunId)).toMatchObject({
      phase: "queued",
      label: "Waiting for Q-3093 to finish",
      cause: "routine_execution_in_progress",
    });
    // The holder's own run is not waiting on itself.
    expect((await executionProjectionsForRuns(db, f.companyId, [holderRunId], now)).get(holderRunId)?.cause).not.toBe("routine_execution_in_progress");

    // A private holder is not named to readers of the waiting task.
    await db.update(issues).set({ visibility: "private" }).where(eq(issues.id, holderIssueId));
    const privateHold = (await executionProjectionsForRuns(db, f.companyId, [waitingRunId], now)).get(waitingRunId);
    expect(privateHold).toMatchObject({ label: "Waiting for another task in this routine to finish", cause: "routine_execution_in_progress" });
    expect(JSON.stringify(privateHold)).not.toContain("Q-3093");
    await db.update(issues).set({ visibility: "open" }).where(eq(issues.id, holderIssueId));

    // Once the holder closes, the routine slot is free and the run is plainly queued.
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, holderIssueId));
    expect((await executionProjectionsForRuns(db, f.companyId, [waitingRunId], now)).get(waitingRunId)).toMatchObject({
      label: "Queued", cause: null,
    });
  });

  it("leaves out queued runs that a preview worktree's cutoff keeps from starting", async () => {
    const f = await fixture({ maxConcurrentRuns: 1, running: 1 });
    const copiedOld = await f.queue({ priority: "critical", createdMinutesAgo: 120 });
    const fresh = await f.queue({ priority: "low", createdMinutesAgo: 5 });
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(await agentQueuedRunLine(db, issueService(db), agent!, now, { cutoff: null })).toEqual([copiedOld, fresh]);
    expect(await agentQueuedRunLine(db, issueService(db), agent!, now, { cutoff: minutesAgo(60) })).toEqual([fresh]);
    // Outside a worktree there is no cutoff and no settings read.
    expect(await worktreeExecutionCutoff(db, {})).toBeNull();
  });

  it("keeps a deep queue's place in line to a few reads, not one per run", async () => {
    const f = await fixture({ maxConcurrentRuns: 20, running: 20 });
    const runIds: string[] = [];
    for (let index = 0; index < 300; index += 1) {
      runIds.push(await f.queue({ priority: (["critical", "high", "medium", "low"] as const)[index % 4], createdMinutesAgo: 300 - index,
        ...(index % 9 === 0 ? { wakeReason: "issue_continuation_needed" } : {}) }));
    }
    const started = performance.now();
    const projections = await executionProjectionsForRuns(db, f.companyId, runIds, now);
    const elapsedMs = performance.now() - started;
    const positions = runIds.map(runId => projections.get(runId)?.agentQueue?.position).sort((a, b) => a! - b!);
    expect(positions).toEqual(runIds.map((_, index) => index + 1));
    expect(projections.get(runIds[0]!)?.agentQueue?.queuedCount).toBe(300);
    // Generous bound for slow CI; the ordering itself is O(n log n).
    expect(elapsedMs).toBeLessThan(5_000);
  });

  it("starts work on a task tree a person created ahead of a newer person assignment, and leaves an agent's tree behind it", async () => {
    const f = await fixture({ maxConcurrentRuns: 1, running: 1 });
    const task = async (input: { createdByUserId?: string; parentId?: string }) => {
      const issueId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: "Task", assigneeAgentId: f.agentId, status: "todo",
        priority: "medium", parentId: input.parentId ?? null, createdByUserId: input.createdByUserId ?? null,
        createdByAgentId: input.createdByUserId ? null : f.agentId });
      return issueId;
    };
    const queueOn = async (issueId: string, wakeReason: string, createdMinutesAgo: number, byPerson = false) => {
      const runId = randomUUID();
      const wakeupRequestId = byPerson ? randomUUID() : null;
      if (wakeupRequestId) await db.insert(agentWakeupRequests).values({ id: wakeupRequestId, companyId: f.companyId,
        agentId: f.agentId, source: "assignment", reason: wakeReason, requestedByActorType: "user", requestedByActorId: "board-user" });
      await db.insert(heartbeatRuns).values({ id: runId, companyId: f.companyId, agentId: f.agentId, status: "queued", issueId,
        wakeupRequestId, createdAt: minutesAgo(createdMinutesAgo), contextSnapshot: { issueId, wakeReason } });
      return runId;
    };
    const personRoot = await task({ createdByUserId: "board-user" });
    const child = await task({ parentId: personRoot });
    const grandchild = await task({ parentId: child });
    const agentRoot = await task({});
    const agentChild = await task({ parentId: agentRoot });
    const agentTreeWork = await queueOn(agentChild, "issue_assigned", 50);
    const subtask = await queueOn(grandchild, "issue_assigned", 40);
    const parentResume = await queueOn(personRoot, "issue_children_completed", 30);
    const newAssignment = await queueOn(await task({ createdByUserId: "board-user" }), "issue_assigned", 5, true);

    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(await agentQueuedRunLine(db, issueService(db), agent!, now)).toEqual([subtask, parentResume, newAssignment, agentTreeWork]);
  });

  it("starts a person's task continuing after the tool-call loop limit with that person's work, and keeps failure recovery behind it", async () => {
    const f = await fixture({ maxConcurrentRuns: 1, running: 1 });
    const personTask = async (status: "todo" | "in_progress") => {
      const issueId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: "Task", assigneeAgentId: f.agentId, status,
        priority: "medium", createdByUserId: "board-user" });
      return issueId;
    };
    const sourceRun = async (issueId: string, status: "succeeded" | "failed", context: Record<string, unknown> = {}) => {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId: f.companyId, agentId: f.agentId, status, issueId,
        createdAt: minutesAgo(80), startedAt: minutesAgo(80), finishedAt: minutesAgo(70),
        contextSnapshot: { issueId, wakeReason: "issue_assigned", ...context } });
      return runId;
    };
    const queued = async (issueId: string, createdMinutesAgo: number, context: Record<string, unknown>,
      input: { retryOfRunId?: string; byPerson?: boolean } = {}) => {
      const runId = randomUUID();
      const wakeupRequestId = input.byPerson ? randomUUID() : null;
      if (wakeupRequestId) await db.insert(agentWakeupRequests).values({ id: wakeupRequestId, companyId: f.companyId,
        agentId: f.agentId, source: "assignment", reason: "issue_assigned", requestedByActorType: "user", requestedByActorId: "board-user" });
      await db.insert(heartbeatRuns).values({ id: runId, companyId: f.companyId, agentId: f.agentId, status: "queued", issueId,
        wakeupRequestId, retryOfRunId: input.retryOfRunId ?? null, createdAt: minutesAgo(createdMinutesAgo),
        contextSnapshot: { issueId, ...context } });
      return runId;
    };
    const loopContinuation = (sourceRunId: string) => ({ wakeReason: "issue_continuation_needed",
      livenessContinuationReason: "agent_tool_call_loop", livenessContinuationSourceRunId: sourceRunId });

    const loopTask = await personTask("in_progress");
    const continuation = await queued(loopTask, 10, loopContinuation((await sourceRun(loopTask, "succeeded")).toUpperCase()));
    const [alone] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, continuation));
    const { facts: [aloneFacts] } = await queuedRunDispatchFacts(db, { agent: { id: f.agentId, companyId: f.companyId },
      queuedRuns: [alone!], dependencyReadiness: new Map(), issueById: new Map([[loopTask, { status: "in_progress", priority: "medium",
        createdByUserId: "board-user" }]]), now });
    expect(aloneFacts!.cleanContinuation).toBe(true);
    expect(queuedRunDispatchClass(aloneFacts!, now)).toBe("person");
    const retryTask = await personTask("in_progress");
    const failedRun = await sourceRun(retryTask, "failed");
    const failureRetry = await queued(retryTask, 20, { ...loopContinuation(failedRun), retryReason: "issue_continuation_needed" },
      { retryOfRunId: failedRun });
    const chainTask = await personTask("in_progress");
    const chained = await queued(chainTask, 15, loopContinuation(await sourceRun(chainTask, "succeeded",
      { wakeReason: "issue_continuation_needed", livenessContinuationReason: "agent_tool_call_loop" })));
    const failedSourceTask = await personTask("in_progress");
    const afterFailure = await queued(failedSourceTask, 12, loopContinuation(await sourceRun(failedSourceTask, "failed")));
    const people = [await queued(await personTask("todo"), 2, { wakeReason: "issue_assigned" }, { byPerson: true }),
      await queued(await personTask("todo"), 1, { wakeReason: "issue_assigned" }, { byPerson: true })];

    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    const line = await agentQueuedRunLine(db, issueService(db), agent!, now);
    expect(line.slice(0, 3)).toEqual([continuation, ...people]);
    expect(line.slice(3).sort()).toEqual([failureRetry, chained, afterFailure].sort());
  });

  it("leaves running runs and other companies' runs out of the line", async () => {
    const f = await fixture({ maxConcurrentRuns: 1, running: 1 });
    const mine = await f.queue({ priority: "medium", createdMinutesAgo: 5 });
    const other = await fixture({ maxConcurrentRuns: 1, running: 1 });
    await other.queue({ priority: "critical", createdMinutesAgo: 50 });
    const projection = (await executionProjectionsForRuns(db, f.companyId, [mine], now)).get(mine);
    expect(projection?.agentQueue).toMatchObject({ position: 1, queuedCount: 1, runningCount: 1 });
  });

  it("excludes running runs in operator_required workspace-owner recovery from agent queue capacity", async () => {
    const f = await fixture({ maxConcurrentRuns: 1, running: 0 });
    const heldIssueId = randomUUID();
    const heldRunId = randomUUID();
    await db.insert(issues).values({
      id: heldIssueId,
      companyId: f.companyId,
      title: "Held copyback task",
      assigneeAgentId: f.agentId,
      status: "in_progress",
      priority: "high",
    });
    await db.insert(heartbeatRuns).values({
      id: heldRunId,
      companyId: f.companyId,
      agentId: f.agentId,
      status: "running",
      issueId: heldIssueId,
      startedAt: minutesAgo(30),
      createdAt: minutesAgo(30),
      contextSnapshot: { issueId: heldIssueId },
    });
    const queuedRunId = await f.queue({ priority: "medium", createdMinutesAgo: 5 });

    // Before entering operator_required recovery, the running run occupies the single slot.
    expect((await agentQueueLinesForRuns(db, f.companyId, [{ id: queuedRunId, agentId: f.agentId }], now)).get(queuedRunId))
      .toMatchObject({ maxConcurrentRuns: 1, runningCount: 1, position: 1, queuedCount: 1 });
    expect((await executionProjectionsForRuns(db, f.companyId, [queuedRunId], now)).get(queuedRunId)?.agentQueue)
      .toMatchObject({ maxConcurrentRuns: 1, runningCount: 1, position: 1, queuedCount: 1 });
    expect(await listUndispatchedQueuedRuns(db, { companyId: f.companyId })).toEqual([]);

    // Entering operator_required without workspaceOwnerStop frees the concurrency slot across projection, queue line, and liveness.
    const actionId = randomUUID();
    await db.insert(issueRecoveryActions).values({
      id: actionId,
      companyId: f.companyId,
      sourceIssueId: heldIssueId,
      kind: "active_run_watchdog",
      status: "escalated",
      ownerType: "board",
      cause: "native_workspace_finalization_owner_unverified",
      fingerprint: `fp-${heldRunId}`,
      evidence: { runId: heldRunId, workspaceOwnerRecovery: { state: "operator_required" } },
      nextAction: "Confirm previous server stopped",
    });
    clearAgentQueueLineCache();

    expect((await agentQueueLinesForRuns(db, f.companyId, [{ id: queuedRunId, agentId: f.agentId }], now)).get(queuedRunId))
      .toBeUndefined();
    const freedProjection = (await executionProjectionsForRuns(db, f.companyId, [queuedRunId], now)).get(queuedRunId);
    expect(freedProjection).toMatchObject({ phase: "queued", label: "Queued", cause: null });
    expect(freedProjection?.agentQueue).toBeUndefined();
    expect((await listUndispatchedQueuedRuns(db, { companyId: f.companyId })).map(run => run.runId))
      .toEqual([queuedRunId]);

    // Transitioning out of operator_required (resuming) or recording workspaceOwnerStop re-occupies the slot.
    await db.update(issueRecoveryActions).set({
      evidence: { runId: heldRunId, workspaceOwnerRecovery: { state: "resuming" } },
    }).where(eq(issueRecoveryActions.id, actionId));
    clearAgentQueueLineCache();
    expect((await executionProjectionsForRuns(db, f.companyId, [queuedRunId], now)).get(queuedRunId)?.agentQueue)
      .toMatchObject({ maxConcurrentRuns: 1, runningCount: 1, position: 1, queuedCount: 1 });

    await db.update(issueRecoveryActions).set({
      evidence: {
        runId: heldRunId,
        workspaceOwnerRecovery: { state: "operator_required" },
        workspaceOwnerStop: { actorId: "operator", confirmedAt: now.toISOString() },
      },
    }).where(eq(issueRecoveryActions.id, actionId));
    clearAgentQueueLineCache();
    expect((await agentQueueLinesForRuns(db, f.companyId, [{ id: queuedRunId, agentId: f.agentId }], now)).get(queuedRunId))
      .toMatchObject({ maxConcurrentRuns: 1, runningCount: 1, position: 1, queuedCount: 1 });

    // A resolved recovery action does not exclude the running run from slot capacity.
    await db.update(issueRecoveryActions).set({
      status: "resolved",
      resolvedAt: now,
      evidence: { runId: heldRunId, workspaceOwnerRecovery: { state: "operator_required" } },
    }).where(eq(issueRecoveryActions.id, actionId));
    clearAgentQueueLineCache();
    expect((await executionProjectionsForRuns(db, f.companyId, [queuedRunId], now)).get(queuedRunId)?.agentQueue)
      .toMatchObject({ maxConcurrentRuns: 1, runningCount: 1, position: 1, queuedCount: 1 });
  });

  it("ranks blocker-stall and blocker-cancelled wakes as dispatch-ready (rank 2) while keeping ordinary blocked runs at rank 3", async () => {
    const f = await fixture({ maxConcurrentRuns: 1, running: 1 });
    const blockerId = randomUUID();
    await db.insert(issues).values({
      id: blockerId,
      companyId: f.companyId,
      title: "Unresolved blocker",
      status: "blocked",
      priority: "high",
    });

    const makeBlockedRun = async (input: {
      priority: "critical" | "high" | "medium" | "low";
      wakeReason: string;
      createdMinutesAgo: number;
    }) => {
      const issueId = randomUUID();
      const runId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId: f.companyId,
        title: `Blocked ${input.wakeReason}`,
        assigneeAgentId: f.agentId,
        status: "blocked",
        priority: input.priority,
      });
      await db.insert(issueRelations).values({
        companyId: f.companyId,
        issueId: blockerId,
        relatedIssueId: issueId,
        type: "blocks",
      });
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: f.companyId,
        agentId: f.agentId,
        status: "queued",
        issueId,
        createdAt: minutesAgo(input.createdMinutesAgo),
        contextSnapshot: { issueId, wakeReason: input.wakeReason },
      });
      return { issueId, runId };
    };

    const makeReadyRun = async (input: {
      status: "in_progress" | "todo";
      priority: "high" | "low";
      createdMinutesAgo: number;
    }) => {
      const issueId = randomUUID();
      const runId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId: f.companyId,
        title: `Ready ${input.status} ${input.priority}`,
        assigneeAgentId: f.agentId,
        status: input.status,
        priority: input.priority,
      });
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: f.companyId,
        agentId: f.agentId,
        status: "queued",
        issueId,
        createdAt: minutesAgo(input.createdMinutesAgo),
        contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      });
      return { issueId, runId };
    };

    const highInProgress = await makeReadyRun({ status: "in_progress", priority: "high", createdMinutesAgo: 5 });
    const highTodo = await makeReadyRun({ status: "todo", priority: "high", createdMinutesAgo: 10 });
    const highBlockerStalled = await makeBlockedRun({ priority: "high", wakeReason: ISSUE_BLOCKER_STALLED_WAKE_REASON, createdMinutesAgo: 20 });
    const highBlockerCancelled = await makeBlockedRun({ priority: "high", wakeReason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON, createdMinutesAgo: 15 });
    const lowReady = await makeReadyRun({ status: "todo", priority: "low", createdMinutesAgo: 25 });
    const criticalOrdinaryBlocked = await makeBlockedRun({ priority: "critical", wakeReason: "issue_assigned", createdMinutesAgo: 30 });

    const runRows = await db.select().from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.status, "queued")));
    const allIssueIds = [
      highInProgress.issueId, highTodo.issueId, highBlockerStalled.issueId,
      highBlockerCancelled.issueId, lowReady.issueId, criticalOrdinaryBlocked.issueId,
    ];
    const readiness = await issueService(db).listDependencyReadiness(f.companyId, allIssueIds);
    const issueRows = await db.select({ id: issues.id, status: issues.status, priority: issues.priority, createdByUserId: issues.createdByUserId })
      .from(issues).where(eq(issues.companyId, f.companyId));
    const { facts } = await queuedRunDispatchFacts(db, {
      agent: { id: f.agentId, companyId: f.companyId },
      queuedRuns: runRows,
      dependencyReadiness: readiness,
      issueById: new Map(issueRows.map(row => [row.id, row])),
      now,
    });
    const rankById = new Map(facts.map(entry => [entry.id, entry.readinessRank]));
    expect(rankById.get(highInProgress.runId)).toBe(0);
    expect(rankById.get(highTodo.runId)).toBe(1);
    expect(rankById.get(highBlockerStalled.runId)).toBe(2);
    expect(rankById.get(highBlockerCancelled.runId)).toBe(2);
    expect(rankById.get(criticalOrdinaryBlocked.runId)).toBe(3);

    // High exception wakes drain behind high in_progress/todo, ahead of low ready work;
    // ordinary dependency-blocked critical work still stays behind ready low work.
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(await agentQueuedRunLine(db, issueService(db), agent!, now)).toEqual([
      highInProgress.runId,
      highTodo.runId,
      highBlockerStalled.runId,
      highBlockerCancelled.runId,
      lowReady.runId,
      criticalOrdinaryBlocked.runId,
    ]);
  });
});

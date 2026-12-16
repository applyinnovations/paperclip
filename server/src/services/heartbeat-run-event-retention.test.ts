import { randomUUID } from "node:crypto";
import {
  agents,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
  nativeRunFinalizations,
} from "@paperclipai/db";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { listAttentionExhaustedRuns } from "./attention-exhausted-runs.js";
import { COMPLETED_HANDOFF_READ_EVENT } from "./chat-completion-delivery.js";
import { DECLINED_INTERACTION_READ_EVENT } from "./chat-interaction-outcome-report.js";
import {
  HEARTBEAT_RUN_EVENT_RETENTION_DEFAULT_DAYS,
  HEARTBEAT_RUN_EVENT_VERBOSE_RETENTION_DEFAULT_HOURS,
  PRESERVED_ALWAYS_EVENT_TYPES,
  PRESERVED_RETRY_EXHAUSTION_MESSAGE_PREFIX,
  heartbeatRunEventRetentionService,
} from "./heartbeat-run-event-retention.js";
import {
  HEARTBEAT_RUN_EVENT_RETENTION_RECHECK_MS,
  registerHeartbeatRunEventRetentionWork,
} from "./heartbeat-run-event-retention-work.js";
import { RETRY_EXHAUSTION_MESSAGE_PREFIX } from "./heartbeat-run-events.js";
import { issueContextUsage } from "./issue-context-usage.js";
import { OWN_PROCESS_START_EVENT_TYPES } from "./native-process-start-events.js";
import { CHILD_TASK_READ_EVENT } from "./native-runtime/native-child-completion-delivery.js";
import { deliveredQueuedCommentIds, TASK_HISTORY_READ_EVENT } from "./queued-comment-delivery.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe("heartbeat run event retention worker lifecycle", () => {
  it("stays in exact parity with owning module event-type and prefix constants", () => {
    expect(PRESERVED_ALWAYS_EVENT_TYPES).toContain(TASK_HISTORY_READ_EVENT);
    expect(PRESERVED_ALWAYS_EVENT_TYPES).toContain(CHILD_TASK_READ_EVENT);
    expect(PRESERVED_ALWAYS_EVENT_TYPES).toContain(COMPLETED_HANDOFF_READ_EVENT);
    expect(PRESERVED_ALWAYS_EVENT_TYPES).toContain(DECLINED_INTERACTION_READ_EVENT);
    expect(PRESERVED_RETRY_EXHAUSTION_MESSAGE_PREFIX).toBe(RETRY_EXHAUSTION_MESSAGE_PREFIX);
  });

  it("schedules continuation when hasMore is true, hourly recheck when done, and resets cursor on error", async () => {
    let registeredTask: {
      run: (signal: AbortSignal) => Promise<void>;
      nextRunAt: () => number | null;
      hasPending: () => Promise<boolean>;
    } | null = null;
    const stopSpy = vi.fn(async () => undefined);
    const coordinator = {
      register: vi.fn((_queue: string, task: NonNullable<typeof registeredTask>) => {
        registeredTask = task;
        return { ready: Promise.resolve(), wake: vi.fn(), stop: stopSpy };
      }),
    };

    const cursor1 = { createdAt: new Date("2026-12-01T00:00:00.000Z"), id: randomUUID() };
    const sweep = vi
      .fn()
      .mockResolvedValueOnce({ runsChecked: 50, deleted: 1000, hasMore: true, cursor: cursor1 })
      .mockRejectedValueOnce(new Error("transient db error"))
      .mockResolvedValueOnce({ runsChecked: 10, deleted: 50, hasMore: false, cursor: null });

    const work = registerHeartbeatRunEventRetentionWork(
      coordinator as any,
      {
        sweep,
        retentionDays: HEARTBEAT_RUN_EVENT_RETENTION_DEFAULT_DAYS,
        verboseRetentionHours: HEARTBEAT_RUN_EVENT_VERBOSE_RETENTION_DEFAULT_HOURS,
      },
      () => true,
    );
    expect(registeredTask).not.toBeNull();

    const controller = new AbortController();
    const baseTime = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseTime);
    try {
      await registeredTask!.run(controller.signal);
      expect(sweep).toHaveBeenNthCalledWith(1, expect.any(Date), null, controller.signal);
      const nextAfterMore = registeredTask!.nextRunAt();
      expect(nextAfterMore).toBe(baseTime + 5_000);

      // Advance past continuation pacing (5s); a failure resets cursor to null so the next run restarts cleanly.
      nowSpy.mockReturnValue(baseTime + 6_000);
      await expect(registeredTask!.run(controller.signal)).rejects.toThrow("transient db error");
      expect(sweep).toHaveBeenNthCalledWith(2, expect.any(Date), cursor1, controller.signal);

      // Advance past retry pacing (60s); next run restarts from cursor=null and schedules hourly recheck.
      nowSpy.mockReturnValue(baseTime + 120_000);
      await registeredTask!.run(controller.signal);
      expect(sweep).toHaveBeenNthCalledWith(3, expect.any(Date), null, controller.signal);
      const nextAfterDone = registeredTask!.nextRunAt();
      expect(nextAfterDone).toBe(baseTime + 120_000 + HEARTBEAT_RUN_EVENT_RETENTION_RECHECK_MS);
    } finally {
      nowSpy.mockRestore();
    }

    await work.stop();
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });
});

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("heartbeat run event retention", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("heartbeat-run-event-retention-");
    db = createDb(database.connectionString);
    const [company] = await db
      .insert(companies)
      .values({ name: "Run event retention fixture", issuePrefix: "EVR" })
      .returning();
    const [agent] = await db
      .insert(agents)
      .values({ companyId: company.id, name: "Event retention agent", adapterType: "process" })
      .returning();
    companyId = company.id;
    agentId = agent.id;
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function insertRun(input: {
    issueId?: string | null;
    nativeIssueId?: string | null;
    status: string;
    finishedHoursAgo: number | null;
    createdHoursAgo: number;
    startedHoursAgo?: number | null;
    runtimeMode?: "legacy" | "native";
    logStore?: string | null;
    logBytes?: number | null;
    retryOfRunId?: string | null;
    contextSnapshot?: Record<string, unknown> | null;
    runnerProfileJson?: Record<string, unknown> | null;
    error?: string | null;
  }) {
    const now = Date.now();
    const issueId = input.issueId ?? null;
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        scopeKind: issueId ? "issue" : "company",
        issueId,
        nativeIssueId: input.nativeIssueId ?? issueId,
        status: input.status,
        runtimeMode: input.runtimeMode ?? "native",
        logStore: input.logStore ?? null,
        logBytes: input.logBytes ?? null,
        retryOfRunId: input.retryOfRunId ?? null,
        contextSnapshot: input.contextSnapshot ?? (issueId ? { issueId } : {}),
        runnerProfileJson: input.runnerProfileJson ?? null,
        error: input.error ?? null,
        createdAt: new Date(now - input.createdHoursAgo * HOUR),
        startedAt:
          input.startedHoursAgo === undefined
            ? new Date(now - input.createdHoursAgo * HOUR)
            : input.startedHoursAgo === null
              ? null
              : new Date(now - input.startedHoursAgo * HOUR),
        finishedAt:
          input.finishedHoursAgo === null ? null : new Date(now - input.finishedHoursAgo * HOUR),
      })
      .returning();
    return run;
  }

  async function insertEvents(
    runId: string,
    events: Array<{
      eventType: string;
      message?: string | null;
      payload?: Record<string, unknown> | null;
      sourceEventId?: string | null;
      createdHoursAgo?: number;
    }>,
    startSeq = 1,
  ) {
    const now = Date.now();
    return db
      .insert(heartbeatRunEvents)
      .values(
        events.map((event, index) => ({
          companyId,
          runId,
          agentId,
          seq: startSeq + index,
          eventType: event.eventType,
          message: event.message ?? null,
          payload: event.payload ?? null,
          sourceEventId: event.sourceEventId ?? null,
          createdAt: new Date(now - (event.createdHoursAgo ?? 0) * HOUR),
        })),
      )
      .returning();
  }

  async function readEvents(runId: string) {
    return db
      .select()
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, runId))
      .orderBy(asc(heartbeatRunEvents.seq));
  }

  it("applies early verbose pruning (12h) and full non-preserved pruning (2d) while protecting live, open-latest, unfinalized, and recent runs", async () => {
    const [openIssue] = await db
      .insert(issues)
      .values({ companyId, title: "Open issue", status: "in_progress" })
      .returning();
    const [closedIssue] = await db
      .insert(issues)
      .values({ companyId, title: "Closed issue", status: "done" })
      .returning();
    const [dormantIssue] = await db
      .insert(issues)
      .values({ companyId, title: "Dormant open issue", status: "todo" })
      .returning();
    const [finalizingIssue] = await db
      .insert(issues)
      .values({ companyId, title: "Finalizing closed issue", status: "done" })
      .returning();

    // 1) Superseded run 18h ago (in verbose window 12h..48h) with finalized S3 log.
    const verboseEligibleRun = await insertRun({
      issueId: openIssue.id,
      status: "succeeded",
      createdHoursAgo: 19,
      finishedHoursAgo: 18,
      logStore: "s3_segments",
      logBytes: 4096,
    });
    // 2) Superseded run 18h ago with unfinalized S3 log (logBytes = null) -> skipped by early verbose tier.
    const unfinalizedS3Run = await insertRun({
      issueId: openIssue.id,
      status: "succeeded",
      createdHoursAgo: 18.5,
      finishedHoursAgo: 18,
      logStore: "s3_segments",
      logBytes: null,
    });
    // 3) Closed-issue run 72h ago (past full 2d window) with unfinalized S3 log -> still pruned at full window.
    const fullExpiredClosedRun = await insertRun({
      issueId: closedIssue.id,
      status: "succeeded",
      createdHoursAgo: 73,
      finishedHoursAgo: 72,
      logStore: "s3_segments",
      logBytes: null,
    });
    // 4) Recent finished run (2h ago) superseding (1) and (2) -> completely untouched.
    const recentRun = await insertRun({
      issueId: openIssue.id,
      status: "succeeded",
      createdHoursAgo: 2.5,
      finishedHoursAgo: 2,
    });
    // 5) Active running run -> completely untouched.
    const runningRun = await insertRun({
      issueId: openIssue.id,
      status: "running",
      createdHoursAgo: 1,
      finishedHoursAgo: null,
    });
    // 6) Latest run on dormant open issue (10 days ago) -> NOT superseded, issue open -> untouched.
    const latestOpenRun = await insertRun({
      issueId: dormantIssue.id,
      status: "succeeded",
      createdHoursAgo: 240,
      finishedHoursAgo: 240,
    });
    // 7) Closed-issue run 10 days ago with an unsettled native finalization -> untouched.
    const unsettledFinalizationRun = await insertRun({
      issueId: finalizingIssue.id,
      status: "succeeded",
      createdHoursAgo: 240,
      finishedHoursAgo: 240,
    });
    await db.insert(nativeRunFinalizations).values({
      runId: unsettledFinalizationRun.id,
      companyId,
      issueId: finalizingIssue.id,
      phase: "finalizing",
      leaseOwner: "native-finalizer:test",
    });

    const mixedEvents = [
      { eventType: "item.delta", payload: { prpEvent: { payload: { text: "tok" } } } },
      { eventType: "tool.execution.started", payload: { prpEvent: { payload: { name: "bash" } } } },
      { eventType: "tool.execution.completed", payload: { prpEvent: { payload: { output: "big" } } } },
      { eventType: "stdout", message: "raw stdout chunk" },
      {
        eventType: "item.started",
        payload: { prpEvent: { payload: { item: { type: "tool_use", name: "read_file" } } } },
      },
      {
        eventType: "item.completed",
        payload: { prpEvent: { payload: { item: { type: "tool_result", output: "huge" } } } },
      },
      // Kept during 12h..48h verbose tier, pruned after 48h full tier:
      {
        eventType: "item.completed",
        payload: { prpEvent: { payload: { kind: "agentMessage", channel: "final", text: "Done." } } },
      },
      {
        eventType: "item.completed",
        payload: {
          prpEvent: {
            payload: { item: { type: "tool_result", result: { document: { key: "plan" } } } },
          },
        },
      },
      { eventType: "turn.completed", payload: { prpEvent: { payload: { status: "completed" } } } },
      { eventType: "runtime_request.created", payload: { prpEvent: { payload: { requestId: "r1" } } } },
      { eventType: "lifecycle", message: "run started" },
      { eventType: "lifecycle", message: null },
      // Always preserved:
      { eventType: "turn.accepted", payload: {} },
    ];

    for (const run of [
      verboseEligibleRun,
      unfinalizedS3Run,
      fullExpiredClosedRun,
      recentRun,
      runningRun,
      latestOpenRun,
      unsettledFinalizationRun,
    ]) {
      await insertEvents(run.id, mixedEvents);
    }

    const service = heartbeatRunEventRetentionService(db, {
      retentionDays: 2,
      verboseRetentionHours: 12,
    });
    const first = await service.sweep();
    expect(first).toMatchObject({ runsChecked: 2, deleted: 6 + 12, hasMore: false, cursor: null });

    // Early verbose run: 6 verbose rows pruned, 7 conversation/lifecycle/preserved rows kept.
    const verboseRemaining = await readEvents(verboseEligibleRun.id);
    expect(verboseRemaining.map((row) => row.eventType)).toEqual([
      "item.completed", // agentMessage
      "item.completed", // plan write receipt
      "turn.completed",
      "runtime_request.created",
      "lifecycle",
      "lifecycle",
      "turn.accepted",
    ]);

    // Full-expired closed run: all 11 non-preserved rows pruned, only turn.accepted remains.
    const fullRemaining = await readEvents(fullExpiredClosedRun.id);
    expect(fullRemaining.map((row) => row.eventType)).toEqual(["turn.accepted"]);

    // Protected runs keep all 12 events untouched.
    for (const protectedRun of [
      unfinalizedS3Run,
      recentRun,
      runningRun,
      latestOpenRun,
      unsettledFinalizationRun,
    ]) {
      expect(await readEvents(protectedRun.id)).toHaveLength(mixedEvents.length);
    }

    // Second sweep is a clean no-op.
    expect(await service.sweep()).toMatchObject({
      runsChecked: 0,
      deleted: 0,
      hasMore: false,
      cursor: null,
    });
  });

  it("preserves context usage, compaction counts, attention retry exhaustion, queued-comment delivery, and controller process events", async () => {
    const [issue] = await db
      .insert(issues)
      .values({ companyId, title: "Invariant check", status: "in_progress", assigneeAgentId: agentId })
      .returning();
    const now = Date.now();
    const commentCreatedAt = new Date(now - 12 * DAY);

    const [firstTurnComment, historyReadComment, bootstrapRetryComment] = await db
      .insert(issueComments)
      .values([
        { companyId, issueId: issue.id, body: "first turn queued", createdAt: commentCreatedAt, updatedAt: commentCreatedAt },
        { companyId, issueId: issue.id, body: "history read comment", createdAt: commentCreatedAt, updatedAt: commentCreatedAt },
        { companyId, issueId: issue.id, body: "bootstrap retry comment", createdAt: commentCreatedAt, updatedAt: commentCreatedAt },
      ])
      .returning();

    const sessionId = `session-${randomUUID()}`;

    // Old exhausted failed run (10 days ago) — superseded by later runs below.
    const exhaustedRun = await insertRun({
      issueId: issue.id,
      status: "failed",
      createdHoursAgo: 240,
      finishedHoursAgo: 239,
      error: "boom",
    });

    // Old succeeded run (9 days ago) with first-turn queued input + task_history.read + usage + compaction.
    const olderSucceededRun = await insertRun({
      issueId: issue.id,
      status: "succeeded",
      createdHoursAgo: 216,
      finishedHoursAgo: 215,
      startedHoursAgo: 216,
      contextSnapshot: {
        issueId: issue.id,
        firstTurnQueuedInput: {
          schema: "paperclip.first-turn-queued-input.v1",
          runId: "placeholder",
          claimedAt: new Date(now - 9 * DAY).toISOString(),
          commentIds: [firstTurnComment.id],
        },
      },
    });
    // Seal firstTurnQueuedInput.runId to the real row id.
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: {
          issueId: issue.id,
          firstTurnQueuedInput: {
            schema: "paperclip.first-turn-queued-input.v1",
            runId: olderSucceededRun.id,
            claimedAt: new Date(now - 9 * DAY).toISOString(),
            commentIds: [firstTurnComment.id],
          },
        },
      })
      .where(eq(heartbeatRuns.id, olderSucceededRun.id));

    // Old bootstrap-continuation retry run (8 days ago) — superseded by newest run.
    const bootstrapRetryRun = await insertRun({
      issueId: issue.id,
      status: "succeeded",
      createdHoursAgo: 192,
      finishedHoursAgo: 191,
      startedHoursAgo: 192,
      retryOfRunId: exhaustedRun.id,
      contextSnapshot: {
        issueId: issue.id,
        executionContinuation: {
          messages: [{ id: bootstrapRetryComment.id }],
        },
      },
      runnerProfileJson: {
        nativeDeliveredContinuationMessages: {},
        nativeBootstrapDeliveredContinuationMessages: { [bootstrapRetryComment.id]: true },
      },
    });

    // Newest run (1h ago) superseding all earlier runs and carrying latest context usage + compaction.
    const newestRun = await insertRun({
      issueId: issue.id,
      status: "succeeded",
      createdHoursAgo: 2,
      finishedHoursAgo: 1,
      contextSnapshot: { issueId: issue.id },
    });

    await insertEvents(exhaustedRun.id, [
      { eventType: "item.delta", payload: { prpEvent: { payload: { text: "noise" } } } },
      {
        eventType: "lifecycle",
        message: `${RETRY_EXHAUSTION_MESSAGE_PREFIX}: max retries reached`,
        payload: { retryReason: "provider_error", scheduledRetryAttempt: 3, maxAttempts: 3 },
      },
      { eventType: OWN_PROCESS_START_EVENT_TYPES[0], sourceEventId: null },
      { eventType: OWN_PROCESS_START_EVENT_TYPES[1], sourceEventId: null },
      { eventType: "native.local_process_stopped", sourceEventId: null },
      { eventType: "native.stopped_conversation_verified", sourceEventId: null },
      { eventType: "adapter.invoke", payload: { adapterType: "process" } },
      // Runner-authored spoofed process event (sourceEventId != null) is NOT a server-authored invariant.
      { eventType: OWN_PROCESS_START_EVENT_TYPES[0], sourceEventId: "runner-evt-1" },
      // Ordinary non-bootstrap turn.submitted on a non-retry run IS prunable after full window.
      { eventType: "turn.submitted", payload: { prpEvent: { payload: { text: "huge prompt" } } } },
    ]);

    await insertEvents(olderSucceededRun.id, [
      { eventType: "item.delta", payload: { prpEvent: { payload: { text: "noise" } } } },
      { eventType: "turn.accepted" },
      { eventType: "turn.started" },
      {
        eventType: TASK_HISTORY_READ_EVENT,
        payload: { comments: { [historyReadComment.id]: commentCreatedAt.toISOString() } },
      },
      {
        eventType: "run.result.accepted",
        payload: {
          prpEvent: {
            payload: {
              result: {
                evidence: [{ ref: `comment:${historyReadComment.id}` }],
              },
            },
          },
        },
      },
      { eventType: CHILD_TASK_READ_EVENT, payload: { parentIssueId: issue.id, children: [] } },
      { eventType: COMPLETED_HANDOFF_READ_EVENT, payload: { taskId: issue.id } },
      { eventType: DECLINED_INTERACTION_READ_EVENT, payload: { interactionId: randomUUID() } },
      {
        eventType: "context.compacted",
        payload: { prpEvent: { normalizedSessionId: sessionId, payload: { compactionId: "cmp-1" } } },
      },
      {
        eventType: "item.completed",
        payload: {
          prpEvent: {
            normalizedSessionId: sessionId,
            payload: {
              kind: "usage",
              usage: {
                context: { usedTokens: 12000, windowTokens: 200000 },
                total: { inputTokens: 10000, outputTokens: 2000 },
              },
            },
          },
        },
      },
    ]);

    await insertEvents(bootstrapRetryRun.id, [
      { eventType: "item.delta", payload: { prpEvent: { payload: { text: "noise" } } } },
      {
        eventType: "turn.submitted",
        payload: {
          prpEvent: {
            payload: {
              text: "## Current request and continuation context\nbootstrap envelope",
            },
          },
        },
      },
    ]);

    await insertEvents(newestRun.id, [
      {
        eventType: "context.compacted",
        payload: { prpEvent: { normalizedSessionId: sessionId, payload: { compactionId: "cmp-2" } } },
      },
      {
        eventType: "item.completed",
        payload: {
          prpEvent: {
            normalizedSessionId: sessionId,
            payload: {
              kind: "usage",
              usage: {
                context: { usedTokens: 45000, windowTokens: 200000 },
                total: { inputTokens: 40000, outputTokens: 5000 },
              },
            },
          },
        },
      },
    ]);

    const service = heartbeatRunEventRetentionService(db, {
      retentionDays: 2,
      verboseRetentionHours: 12,
    });
    const result = await service.sweep();
    expect(result.deleted).toBe(5); // 3 from exhaustedRun (delta, spoofed process, non-bootstrap turn.submitted) + 1 delta from olderSucceededRun + 1 delta from bootstrapRetryRun

    // 1) Context-window usage + compaction counts across superseded runs stay intact.
    const usage = await issueContextUsage(db, companyId, {
      id: issue.id,
      assigneeAgentId: agentId,
    });
    expect(usage).toMatchObject({
      runId: newestRun.id,
      sessionId,
      usedTokens: 45000,
      windowTokens: 200000,
      compactions: 2,
    });

    // 2) Attention feed retry-exhaustion receipts stay intact.
    const exhaustedRows = await listAttentionExhaustedRuns(db, companyId);
    expect(exhaustedRows.find((row) => row.id === exhaustedRun.id)).toMatchObject({
      id: exhaustedRun.id,
      exhaustionMessage: `${RETRY_EXHAUSTION_MESSAGE_PREFIX}: max retries reached`,
    });

    // 3) Queued-comment delivery via turn.accepted/started, task_history.read + run.result.accepted,
    //    and bootstrap-retry turn.submitted all stay intact.
    const delivered = await deliveredQueuedCommentIds(db, {
      companyId,
      issueId: issue.id,
      agentId,
      commentIds: [firstTurnComment.id, historyReadComment.id, bootstrapRetryComment.id],
    });
    expect([...delivered].sort()).toEqual(
      [firstTurnComment.id, historyReadComment.id, bootstrapRetryComment.id].sort(),
    );

    // 4) Server-authored controller process events, adapter.invoke, and handoff read receipts remain.
    expect((await readEvents(exhaustedRun.id)).map((row) => row.eventType)).toEqual([
      "lifecycle",
      OWN_PROCESS_START_EVENT_TYPES[0],
      OWN_PROCESS_START_EVENT_TYPES[1],
      "native.local_process_stopped",
      "native.stopped_conversation_verified",
      "adapter.invoke",
    ]);
    expect((await readEvents(olderSucceededRun.id)).map((row) => row.eventType)).toEqual([
      "turn.accepted",
      "turn.started",
      TASK_HISTORY_READ_EVENT,
      "run.result.accepted",
      CHILD_TASK_READ_EVENT,
      COMPLETED_HANDOFF_READ_EVENT,
      DECLINED_INTERACTION_READ_EVENT,
      "context.compacted",
      "item.completed",
    ]);
    expect((await readEvents(bootstrapRetryRun.id)).map((row) => row.eventType)).toEqual([
      "turn.submitted",
    ]);
  });

  it("drains large backlogs across bounded batches with cursor continuation and honors abort and disabled options", async () => {
    const [closedIssue] = await db
      .insert(issues)
      .values({ companyId, title: "Batch drain issue", status: "cancelled" })
      .returning();

    const runIds: string[] = [];
    for (let index = 0; index < 3; index++) {
      const run = await insertRun({
        issueId: closedIssue.id,
        status: "succeeded",
        createdHoursAgo: 120 - index,
        finishedHoursAgo: 119 - index,
      });
      runIds.push(run.id);
      await insertEvents(run.id, [
        { eventType: "item.delta" },
        { eventType: "item.delta" },
        { eventType: "item.delta" },
        { eventType: "item.delta" },
        { eventType: "turn.accepted" },
      ]);
    }

    // Disabled retentionDays=0 deletes nothing.
    const disabled = heartbeatRunEventRetentionService(db, { retentionDays: 0 });
    expect(await disabled.sweep()).toMatchObject({ runsChecked: 0, deleted: 0, hasMore: false, cursor: null });

    // Pre-aborted signal deletes nothing.
    const bounded = heartbeatRunEventRetentionService(db, {
      retentionDays: 2,
      verboseRetentionHours: 0,
      runBatchSize: 2,
      eventDeleteBatchSize: 3,
      maxDeleteBatchesPerSweep: 2,
    });
    const aborted = new AbortController();
    aborted.abort();
    expect(await bounded.sweep(new Date(), null, aborted.signal)).toMatchObject({
      runsChecked: 0,
      deleted: 0,
    });

    // Sweep 1 hits the 2-batch * 3-row = 6-row cap mid-batch and signals hasMore: true.
    const pass1 = await bounded.sweep();
    expect(pass1.deleted).toBe(6);
    expect(pass1.hasMore).toBe(true);

    // Continue until drained.
    let totalDeleted = pass1.deleted;
    let cursor = pass1.cursor;
    let hasMore = pass1.hasMore;
    let iterations = 1;
    while (hasMore && iterations < 10) {
      const next = await bounded.sweep(new Date(), cursor);
      totalDeleted += next.deleted;
      cursor = next.cursor;
      hasMore = next.hasMore;
      iterations++;
    }
    expect(hasMore).toBe(false);
    expect(cursor).toBeNull();
    expect(totalDeleted).toBe(12); // 3 runs * 4 item.delta rows

    // Every run still retains its preserved turn.accepted row.
    for (const runId of runIds) {
      expect((await readEvents(runId)).map((row) => row.eventType)).toEqual(["turn.accepted"]);
    }
  });
});

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueRecoveryActions, issues, type Db,
} from "@paperclipai/db";
import { wakeWaitersOfStalledIssues } from "../services/recovery/blocker-stall-wakeups.js";
import { isDeterministicSetupFailureCode } from "../services/recovery/stall-wake-setup-prerequisites.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

// Fork (APP-2521): stall wakes stop re-running setup a retry cannot fix, and a
// waiter takes one stall wake at a time. Upstream's own stall-wake suite was
// pruned (#22831); these cases cover only the fork's checks on top of it.
(support.supported ? describe : describe.skip)("issue_blocker_stalled wakes after setup failures (APP-2521)", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("blocker-stall-");
    db = createDb(external ?? temporary!.connectionString);
    db.$client.options.onnotice = () => {};
  }, 30_000);
  afterEach(async () => { vi.restoreAllMocks(); await db.execute(sql`truncate companies cascade`); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  // Records each wake the way the queue does, so the idempotency check sees it.
  function wakeRecorder() {
    const calls: Array<{ agentId: string; input: Record<string, any> }> = [];
    const enqueueWakeup = vi.fn(async (agentId: string, input: Record<string, any>) => {
      calls.push({ agentId, input });
      const [row] = await db.insert(agentWakeupRequests).values({ companyId: input.payload.companyId ?? companyIdOf.get(agentId)!,
        agentId, source: input.source, triggerDetail: input.triggerDetail, reason: input.reason, payload: input.payload,
        idempotencyKey: input.idempotencyKey, status: "queued" }).returning();
      return { id: row.id };
    });
    return { calls, enqueueWakeup };
  }
  const companyIdOf = new Map<string, string>();

  async function fixture(options: { ownerType?: "board" | "agent"; status?: "active" | "escalated" } = {}) {
    const companyId = randomUUID(), parentAgent = randomUUID(), childAgent = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Stall", issuePrefix: `S${companyId.slice(0, 6)}` });
    await db.insert(agents).values([
      { id: parentAgent, companyId, name: "Parent owner", role: "engineer", status: "idle" },
      { id: childAgent, companyId, name: "Child owner", role: "engineer", status: "idle" },
    ]);
    companyIdOf.set(parentAgent, companyId); companyIdOf.set(childAgent, companyId);
    const [parent] = await db.insert(issues).values({ companyId, title: "Parent", status: "blocked", assigneeAgentId: parentAgent }).returning();
    const [child] = await db.insert(issues).values({ companyId, title: "Child", status: "blocked", parentId: parent.id,
      assigneeAgentId: childAgent }).returning();
    const [action] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: child.id,
      kind: "run_recovery", status: options.status ?? "escalated", ownerType: options.ownerType ?? "board",
      cause: "execution_recovery_budget_exhausted", fingerprint: "fixture", nextAction: "Retry the run or reassign the task" }).returning();
    return { companyId, parentAgent, childAgent, parent, child, action };
  }

  // APP-2521: a waiter whose `reuse_existing` workspace was archived failed
  // setup on every stall wake, and each refusal was retried ten minutes later
  // (24 runs in 3.5 h).
  async function failWake(companyId: string, agentId: string, errorCode: string, minutesAgo: number) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "automation",
      status: "failed", errorCode }).returning();
    await db.update(agentWakeupRequests).set({ status: "failed", runId: run.id,
      requestedAt: new Date(Date.now() - minutesAgo * 60_000) })
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.status, "queued")));
  }

  it("classifies setup failures a retry cannot fix", () => {
    for (const code of ["workspace_validation_failed", "configuration_incomplete", "model_not_found", "project_access_denied",
      "low_trust_boundary_mismatch"]) expect(isDeterministicSetupFailureCode(code)).toBe(true);
    for (const code of ["setup_failed", "adapter_failed", "process_lost", "controller_lease_lost", null, undefined])
      expect(isDeterministicSetupFailureCode(code)).toBe(false);
  });

  it("does not wake again after a deterministic setup failure until the waiter's workspace binding changes", async () => {
    const f = await fixture();
    await db.update(issues).set({ executionWorkspacePreference: "reuse_existing" }).where(eq(issues.id, f.parent.id));
    const { calls, enqueueWakeup } = wakeRecorder();
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(1);
    await failWake(f.companyId, f.parentAgent, "workspace_validation_failed", 24 * 60);

    // A day later, the same binding still fails the same way: no wake.
    const settled = await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(1);
    expect(settled).toMatchObject({ woken: 0, alreadyWoken: 1, retryAt: null });

    // The board clears or repoints the binding: the stall is delivered again.
    await db.update(issues).set({ executionWorkspaceId: null, executionWorkspacePreference: null }).where(eq(issues.id, f.parent.id));
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(2);
  });

  // Review of 6968aa54: suppression keyed on one stall let a second stalled
  // child, or a replacement recovery action, re-run the same failing setup.
  it("settles every stall for a waiter after a deterministic failure, until a prerequisite changes", async () => {
    const f = await fixture();
    await db.update(issues).set({ executionWorkspacePreference: "reuse_existing" }).where(eq(issues.id, f.parent.id));
    const [second] = await db.insert(issues).values({ companyId: f.companyId, title: "Second child", status: "blocked",
      parentId: f.parent.id, assigneeAgentId: f.childAgent }).returning();
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: second.id, kind: "run_recovery",
      status: "escalated", ownerType: "board", cause: "execution_recovery_budget_exhausted", fingerprint: "second", nextAction: "Retry" });
    const { calls, enqueueWakeup } = wakeRecorder();
    // Two stalled children: one wake, the other waits for it to settle.
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(1);
    await failWake(f.companyId, f.parentAgent, "workspace_validation_failed", 1);

    // The other child's stall has no attempt of its own, but fails the same way: no wake.
    const settled = await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(1);
    expect(settled).toMatchObject({ woken: 0, alreadyWoken: 2, retryAt: null });

    // A replacement recovery action is a new stall, but the waiter's setup has not changed: no wake.
    const firstStalled = calls[0]!.input.contextSnapshot.blockerStall.stalledIssueId as string;
    await db.update(issueRecoveryActions).set({ status: "resolved", resolvedAt: new Date() })
      .where(eq(issueRecoveryActions.sourceIssueId, firstStalled));
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: firstStalled, kind: "run_recovery",
      status: "escalated", ownerType: "board", cause: "execution_recovery_budget_exhausted", fingerprint: "replacement", nextAction: "Retry" });
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(1);

    // The binding is cleared: one fresh attempt, the other stall waits for it.
    await db.update(issues).set({ executionWorkspacePreference: null }).where(eq(issues.id, f.parent.id));
    const retried = await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(2);
    expect(retried).toMatchObject({ woken: 1, deferred: 1 });
  });

  it("retries a deterministic failure after the agent's configuration is repaired or the waiter is reassigned", async () => {
    const f = await fixture();
    const { calls, enqueueWakeup } = wakeRecorder();
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    await failWake(f.companyId, f.parentAgent, "model_not_found", 60);
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(1);

    // The model is corrected; the workspace binding is unchanged.
    await db.update(agents).set({ adapterConfig: { model: "a-model-that-exists" } }).where(eq(agents.id, f.parentAgent));
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(2);
    await failWake(f.companyId, f.parentAgent, "project_access_denied", 60);
    // Agent status changes on every run and is not a prerequisite.
    await db.update(agents).set({ status: "running", updatedAt: new Date() }).where(eq(agents.id, f.parentAgent));
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(2);

    // The waiter is reassigned to a working agent; the workspace binding is unchanged.
    const working = randomUUID();
    await db.insert(agents).values({ id: working, companyId: f.companyId, name: "Working", role: "engineer", status: "idle" });
    companyIdOf.set(working, f.companyId);
    await db.update(issues).set({ assigneeAgentId: working }).where(eq(issues.id, f.parent.id));
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(3);
    expect(calls[2]!.agentId).toBe(working);
  });

  it("gives a waiter one stall wake at a time", async () => {
    const f = await fixture();
    const [second] = await db.insert(issues).values({ companyId: f.companyId, title: "Second child", status: "blocked",
      parentId: f.parent.id, assigneeAgentId: f.childAgent }).returning();
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: second.id, kind: "run_recovery",
      status: "escalated", ownerType: "board", cause: "execution_recovery_budget_exhausted", fingerprint: "second", nextAction: "Retry" });
    const { calls, enqueueWakeup } = wakeRecorder();
    const first = await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(1);
    expect(first).toMatchObject({ woken: 1, deferred: 1 });
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(1);
    await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.companyId, f.companyId));
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map(call => call.input.contextSnapshot.blockerStall.stalledIssueId))).toEqual(new Set([f.child.id, second.id]));
  });
});

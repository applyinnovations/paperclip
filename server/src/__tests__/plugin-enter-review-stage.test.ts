import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, approvals, budgetPolicies, companies, costEvents, createDb, heartbeatRuns, issueApprovals,
  issueExecutionDecisions, issueRecoveryActions, issueRelations, issues, issueThreadInteractions, issueTreeHolds,
  toolActionRequests, toolInvocations,
} from "@paperclipai/db";
import { buildHostServices } from "../services/plugin-host-services.js";
import type { PluginEventBus } from "../services/plugin-event-bus.js";
import { pluginCapabilityValidator } from "../services/plugin-capability-validator.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const wakeup = vi.hoisted(() => vi.fn());
vi.mock("../services/heartbeat.js", async importOriginal => ({
  ...await importOriginal<typeof import("../services/heartbeat.js")>(),
  heartbeatService: () => ({ wakeup }),
}));

it("requires both capabilities in the server validator", () => {
  expect(pluginCapabilityValidator().getRequiredCapabilities("issues.enterReviewStage")).toEqual(["issues.update", "issues.wakeup"]);
});

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("plugin review entry under the issue lock", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let services: ReturnType<typeof buildHostServices>;
  const companyId = randomUUID();
  const executor = randomUUID();
  const reviewer = randomUUID();
  const stageId = randomUUID();
  const participant = { type: "agent", agentId: reviewer };
  const policy = { mode: "normal", commentRequired: true, stages: [
    { id: stageId, type: "review", approvalsNeeded: 1, participants: [{ id: randomUUID(), ...participant }] },
  ] };
  const pending = {
    status: "pending", currentStageId: stageId, currentStageIndex: 0, currentStageType: "review",
    currentParticipant: participant, returnAssignee: { type: "agent", agentId: executor },
    completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
  };
  let issueId: string;
  const runId = randomUUID();
  const enter = () => services.issues.enterReviewStage({ companyId, issueId });
  const read = () => db.select().from(issues).where(eq(issues.id, issueId));
  const actions = () => db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
  const audit = () => db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
  const set = (patch: Partial<typeof issues.$inferInsert>) => db.update(issues).set(patch).where(eq(issues.id, issueId));

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("plugin-review-");
    db = createDb(temp.connectionString);
    services = buildHostServices(db, randomUUID(), "test.review", {
      forPlugin: () => ({ emit: async () => {}, subscribe: () => {}, clear: () => {} }),
    } as unknown as PluginEventBus);
    await db.insert(companies).values({ id: companyId, name: "Review" });
    await db.insert(agents).values([executor, reviewer].map(id => ({
      id, companyId, name: id, status: "idle", role: "engineer", adapterType: "process",
    })));
  }, 30_000);

  beforeEach(async () => {
    wakeup.mockReset().mockResolvedValue({ id: runId });
    issueId = randomUUID();
    await db.update(agents).set({ status: "idle", runtimeConfig: {} }).where(eq(agents.id, reviewer));
    await db.delete(budgetPolicies).where(eq(budgetPolicies.companyId, companyId));
    await db.insert(issues).values({ id: issueId, companyId, title: "Review target", status: "todo",
      assigneeAgentId: executor, executionPolicy: policy });
  });

  afterAll(async () => {
    services?.dispose();
    await temp?.cleanup();
  });

  async function block(cause = "environment_provider_unavailable", evidence = {}) {
    await set({ status: "blocked", blockedTransitionAt: new Date(), blockedOwnerNotifiedAt: new Date() });
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: issueId, kind: "stranded_assigned_issue", cause, evidence,
      ownerType: "user", ownerUserId: "owner", fingerprint: randomUUID(), nextAction: "board_escalation",
    }).returning();
    return action.id;
  }

  async function refused(refusalCode: string) {
    const before = await read();
    const holds = await actions();
    const result = await enter();
    expect(result).toMatchObject({ outcome: "refused", refusalCode, owner: { assigneeAgentId: before[0].assigneeAgentId } });
    expect(result.issue).not.toHaveProperty("claimTokenHash");
    expect(await read()).toEqual(before);
    expect(await actions()).toEqual(holds);
    expect(await audit()).toEqual([]);
    expect(wakeup).not.toHaveBeenCalled();
  }

  it("settles stranded recovery before a single wake across concurrent requests", async () => {
    const actionId = await block();
    const metadata = { headSha: "abc" };
    const request = () => services.issues.enterReviewStage({
      companyId, issueId, reason: "ready", contextSource: "test", idempotencyKey: "key", metadata,
    });
    const results = await Promise.all([request(), request()]);
    expect(results).toContainEqual(expect.objectContaining({ outcome: "already_in_review" }));
    expect(results.find(r => r.outcome === "entered")).toMatchObject({
      stageId, participantAgentId: reviewer, settledRecoveryActionId: actionId, wakeQueued: true, runId,
      issue: { status: "in_review", assigneeAgentId: reviewer, blockedTransitionAt: null, blockedOwnerNotifiedAt: null,
        executionState: { returnAssignee: pending.returnAssignee, currentParticipant: participant } },
    });
    expect(await actions()).toMatchObject([{ status: "resolved", outcome: "handed_back" }]);
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(wakeup).toHaveBeenCalledWith(reviewer, expect.objectContaining({
      reason: "ready", idempotencyKey: "key", contextSnapshot: expect.objectContaining({ source: "test" }),
    }));
    expect(await audit()).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "issue.updated", details: expect.objectContaining({
        metadata, reason: "ready", settledRecoveryActionId: actionId, _previous: { status: "blocked", assigneeAgentId: executor },
      }) }),
      expect.objectContaining({ action: "issue.assignment_wakeup_requested" }),
    ]));
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
  });

  it.each(["todo", "in_progress"])("starts review from %s", async status => {
    await set({ status });
    expect(await enter()).toMatchObject({ outcome: "entered", runId, wakeQueued: true,
      issue: { executionState: { returnAssignee: pending.returnAssignee } } });
    expect(wakeup).toHaveBeenCalledWith(reviewer, expect.objectContaining({ reason: "plugin_enter_review_stage" }));
  });

  it("rolls back both writes when the activity cannot be serialized", async () => {
    await block();
    const before = await read();
    const holds = await actions();
    await expect(services.issues.enterReviewStage({ issueId, companyId, metadata: { invalid: "bad\u0000value" } }))
      .rejects.toThrow();
    expect(await read()).toEqual(before);
    expect(await actions()).toEqual(holds);
    expect(await audit()).toEqual([]);
    expect(wakeup).not.toHaveBeenCalled();
  });

  it("resumes the same review and keeps the committed result when wake fails", async () => {
    await block("execution_review_participant_recovery");
    await set({ executionState: pending, assigneeAgentId: reviewer });
    wakeup.mockRejectedValueOnce(new Error("offline"));
    expect(await enter()).toMatchObject({ outcome: "entered", wakeQueued: false, runId: null, issue: { executionState: pending } });
    expect((await read())[0].executionState).toEqual(pending);
    expect(await enter()).toMatchObject({ outcome: "already_in_review" });
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it.each(["done", "cancelled"])("preserves %s", async status => {
    await set({ status });
    await refused("terminal_status");
  });
  it("requires a configured review", async () => {
    await set({ executionPolicy: null });
    await refused("no_review_stage");
  });
  it("preserves changes until explicit re-review", async () => {
    await set({ executionState: { ...pending, status: "changes_requested" } });
    await refused("changes_requested_active");
    expect(await services.issues.enterReviewStage({ issueId, companyId, allowFromChangesRequested: true }))
      .toMatchObject({ outcome: "entered" });
  });
  it("never replaces approval", async () => {
    await set({ executionState: { ...pending, currentStageType: "approval" } });
    await refused("pending_approval_stage");
  });
  it("honors a manual block even with stranded recovery", async () => {
    await block();
    await db.insert(activityLog).values({ companyId, entityId: issueId, entityType: "issue", action: "issue.updated",
      actorType: "user", actorId: "human", details: { status: "blocked" } });
    const before = await audit();
    const holds = await actions();
    expect(await enter()).toMatchObject({ outcome: "refused", refusalCode: "human_hold" });
    expect(await audit()).toEqual(before);
    expect(await actions()).toEqual(holds);
    expect(wakeup).not.toHaveBeenCalled();
  });
  it("honors ancestor pause", async () => {
    const [parent] = await db.insert(issues).values({ companyId, title: "Parent" }).returning();
    await set({ parentId: parent.id });
    await db.insert(issueTreeHolds).values({ companyId, rootIssueId: parent.id, mode: "pause" });
    await refused("subtree_pause_hold");
  });
  it("honors human assignment", async () => {
    await set({ assigneeAgentId: null, assigneeUserId: "human" });
    await refused("human_assigned");
  });
  it("preserves declared owners", async () => {
    await block();
    await set({ unblockDescriptor: { owner: { userId: "owner" }, action: "Check" } });
    await refused("human_hold");
    await set({ unblockDescriptor: { owner: { agentId: executor }, action: "Check" } });
    await refused("explicit_blocker_hold");
  });
  it("counts private cancelled blockers and keeps the edge after completion", async () => {
    const [other] = await db.insert(issues).values({ companyId, title: "Private", visibility: "private", status: "cancelled" }).returning();
    await db.insert(issueRelations).values({ companyId, issueId: other.id, relatedIssueId: issueId, type: "blocks" });
    await refused("unresolved_dependencies");
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, other.id));
    expect((await enter()).outcome).toBe("entered");
    expect(await db.select().from(issueRelations).where(eq(issueRelations.relatedIssueId, issueId))).toHaveLength(1);
  });
  it("honors effective human resolution", async () => {
    await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "request_confirmation",
      effectiveResolverPolicy: "human_only", payload: { version: 1, prompt: "Continue?" } });
    await refused("human_hold_pending_interaction");
  });
  it.each(["approved", "pending", "executing"] as const)("honors %s tool requests", async status => {
    const [invocation] = await db.insert(toolInvocations).values({ companyId, issueId, toolName: "test" }).returning();
    await db.insert(toolActionRequests).values({ companyId, issueId, invocationId: invocation.id, status,
      canonicalArgumentsHash: "hash", canonicalArgumentsSummary: { summary: "test" } });
    await refused("human_hold_pending_interaction");
  });
  it("honors pending approvals", async () => {
    const [approval] = await db.insert(approvals).values({ companyId, type: "hire_agent", payload: {} }).returning();
    await db.insert(issueApprovals).values({ companyId, issueId, approvalId: approval.id });
    await refused("human_hold_pending_approval");
  });
  it("honors workspace reconciliation", async () => {
    await block("native_continuation_requires_reconciliation", { workspaceRestoreFailure: "restore_unsafe_archive" });
    await refused("execution_recovery_reconciliation_hold");
  });
  it("rejects unexplained and configuration blocks", async () => {
    await set({ status: "blocked" });
    await refused("blocked_non_recovery_hold");
    await block("configuration_incomplete");
    await refused("blocked_non_recovery_hold");
  });
  it.each(["executionRunId", "checkoutRunId"])("preserves live %s but clears stale locks", async key => {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: executor, invocationSource: "assignment",
      status: key === "executionRunId" ? "running" : "queued" }).returning();
    await set({ [key]: run.id });
    await refused("active_execution_in_progress");
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, run.id));
    expect(await enter()).toMatchObject({ outcome: "entered", issue: { [key]: null } });
  });
  it.each([["paused", "reviewer_paused"], ["terminated", "no_eligible_reviewer"],
    ["pending_approval", "reviewer_not_invokable"]])("rejects a %s reviewer", async (status, code) => {
    await block();
    await db.update(agents).set({ status }).where(eq(agents.id, reviewer));
    await refused(code);
  });
  it("requires wake on demand", async () => {
    await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: false } } }).where(eq(agents.id, reviewer));
    await refused("reviewer_not_invokable");
  });
  it("checks reviewer budget before writing", async () => {
    await db.insert(budgetPolicies).values({ companyId, scopeType: "agent", scopeId: reviewer, windowKind: "lifetime", amount: 1 });
    await db.insert(costEvents).values({ companyId, agentId: reviewer, provider: "test", model: "test", costCents: 10, occurredAt: new Date() });
    await refused("budget_blocked");
  });
  it("hides foreign and private issues", async () => {
    await expect(services.issues.enterReviewStage({ companyId: randomUUID(), issueId })).rejects.toThrow("Issue not found");
    await set({ visibility: "private" });
    await expect(enter()).rejects.toThrow("Issue not found");
    expect(wakeup).not.toHaveBeenCalled();
  });
});

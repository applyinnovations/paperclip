import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issueRelations, issueThreadInteractions, issueTreeHolds, issues } from "@paperclipai/db";
import { startRecoveryPostgres } from "../../__tests__/helpers/recovery-postgres.js";
import type { PrpStructuredRunResult } from "../../vendor/paperclip-runner/index.js";
import { nativeCompletionFeedback } from "./native-completion-feedback.js";

const finished: PrpStructuredRunResult = {
  schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: "Work is in place.",
  completionClaim: { contractRevision: "test", objectiveSatisfied: true, criteria: [], remainingWork: [] },
  evidence: [], verification: [], attentionRequests: [], artifacts: [],
};
// Failing case 1: a waiting report with nothing that will deliver the response.
const responseWake: PrpStructuredRunResult = { ...finished, reportedWorkDisposition: "yielded",
  continuation: { kind: "response_wake", summary: "waiting on external PR", idempotencyKey: "k1" } };
const blocked = (owner: { kind: "agent" | "external" | "user"; name: string }, unblockAction: string): PrpStructuredRunResult => ({
  ...finished, reportedWorkDisposition: "blocked",
  completionClaim: { ...finished.completionClaim, objectiveSatisfied: false },
  blocker: { reasonCode: "waiting_on_external_change", owner, scope: "task_wide", unblockAction },
});

describe("native wait authority feedback", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => { temporary = await startRecoveryPostgres("native-wait-authority-"); db = createDb(temporary.connectionString); });
  afterAll(async () => { await temporary?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    const prefix = `WA${companyId.slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Wait authority", issuePrefix: prefix });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", adapterType: "paperclip_runner", status: "active" });
    await db.insert(issues).values({ id: issueId, companyId, identifier: `${prefix}-1`, title: "Ship the change", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId, status: "running", runtimeMode: "native", contextSnapshot: { issueId } });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    return { companyId, agentId, issueId, runId };
  }
  async function question(value: Awaited<ReturnType<typeof fixture>>) {
    const [row] = await db.insert(issueThreadInteractions).values({ companyId: value.companyId, issueId: value.issueId,
      sourceRunId: value.runId, createdByAgentId: value.agentId, kind: "ask_user_questions", status: "pending", continuationPolicy: "wake_assignee",
      payload: { version: 1, questions: [{ id: "choice", prompt: "Which option?", selectionMode: "single", required: true, allowOther: true, options: [] }] } }).returning();
    return row!;
  }
  async function dependency(value: Awaited<ReturnType<typeof fixture>>) {
    const [blocker] = await db.insert(issues).values({ companyId: value.companyId, title: "Prerequisite", status: "todo" }).returning();
    await db.insert(issueRelations).values({ companyId: value.companyId, issueId: blocker!.id, relatedIssueId: value.issueId, type: "blocks" });
  }
  async function monitor(value: Awaited<ReturnType<typeof fixture>>) {
    const nextCheckAt = new Date(Date.now() + 60 * 60_000);
    await db.update(issues).set({ monitorNextCheckAt: nextCheckAt,
      executionPolicy: { monitor: { nextCheckAt: nextCheckAt.toISOString(), notes: "Check the pull request" } } })
      .where(eq(issues.id, value.issueId));
  }

  describe("response_wake", () => {
    it("rejects an unbacked wait on a Standard task with actionable guidance", async () => {
      const value = await fixture();
      const rejection = nativeCompletionFeedback(db, value.runId, responseWake);
      await expect(rejection).rejects.toThrow(/set_task_monitor[\s\S]*continuation\.kind "monitor"/);
      await expect(nativeCompletionFeedback(db, value.runId, responseWake)).rejects.toThrow(/request_human_input/);
      await expect(nativeCompletionFeedback(db, value.runId, responseWake)).rejects.toThrow(/paperclip_block with a concrete wake target/);
      // A scheduled monitor is reported as a monitor wait, not a response wait.
      await monitor(value);
      await expect(nativeCompletionFeedback(db, value.runId, responseWake)).rejects.toThrow("set_task_monitor");
      await expect(nativeCompletionFeedback(db, value.runId, { ...responseWake,
        continuation: { kind: "monitor", summary: "Check the pull request", idempotencyKey: "k2" } }))
        .resolves.toContain("Monitor wait accepted");
    });

    it("keeps waits backed by a pending card, a dependency, a pause or a Board comment", async () => {
      const carded = await fixture();
      const card = await question(carded);
      await expect(nativeCompletionFeedback(db, carded.runId, responseWake)).resolves.toContain(`Pending request: ${card.id}`);

      const dependent = await fixture();
      await dependency(dependent);
      await expect(nativeCompletionFeedback(db, dependent.runId, responseWake)).resolves.toContain("unresolved dependencies");

      const paused = await fixture();
      await db.insert(issueTreeHolds).values({ companyId: paused.companyId, rootIssueId: paused.issueId, mode: "pause" });
      await expect(nativeCompletionFeedback(db, paused.runId, responseWake)).resolves.toContain("report accepted");

      const commented = await fixture();
      const wakeId = randomUUID();
      await db.insert(agentWakeupRequests).values({ id: wakeId, companyId: commented.companyId, agentId: commented.agentId,
        runId: commented.runId, source: "automation", reason: "issue_commented", requestedByActorType: "user",
        requestedByActorId: "board-user", payload: { issueId: commented.issueId, commentId: randomUUID() } });
      await db.update(heartbeatRuns).set({ wakeupRequestId: wakeId }).where(eq(heartbeatRuns.id, commented.runId));
      await expect(nativeCompletionFeedback(db, commented.runId, responseWake)).resolves.toContain("report accepted");
      // An agent's comment is not a Board response origin.
      await db.update(agentWakeupRequests).set({ requestedByActorType: "agent" }).where(eq(agentWakeupRequests.id, wakeId));
      await expect(nativeCompletionFeedback(db, commented.runId, responseWake)).rejects.toThrow("set_task_monitor");
    });

    it("leaves Plan-mode waits to the plan review settlement", async () => {
      const value = await fixture();
      await db.update(issues).set({ workMode: "planning" }).where(eq(issues.id, value.issueId));
      await expect(nativeCompletionFeedback(db, value.runId, responseWake)).resolves.not.toContain("set_task_monitor");
    });
  });

  describe("paperclip_block", () => {
    it("rejects a prose-only external wait and accepts a concrete GitHub wake target", async () => {
      const value = await fixture();
      await expect(nativeCompletionFeedback(db, value.runId, blocked({ kind: "external", name: "release" }, "waiting for rollout")))
        .rejects.toThrow(/names nothing that will wake the task[\s\S]*set_dependencies[\s\S]*owner\/repo#N[\s\S]*blocker\.owner\.kind "user"[\s\S]*set_task_monitor/);
      await expect(nativeCompletionFeedback(db, value.runId, blocked({ kind: "external", name: "release" }, "Waiting on org/provider-repo#1228")))
        .resolves.toContain("Blocker report accepted");
      await expect(nativeCompletionFeedback(db, value.runId, blocked({ kind: "external", name: "release" },
        "Waiting for https://github.com/org/provider-repo/pull/77 to merge"))).resolves.toContain("Blocker report accepted");
    });

    it("rejects a prose-only self-owned agent wait unless a dependency, card or monitor backs it", async () => {
      const value = await fixture();
      const self = blocked({ kind: "agent", name: "Worker" }, "waiting on legal rollout");
      await expect(nativeCompletionFeedback(db, value.runId, self)).rejects.toThrow("names nothing that will wake the task");
      // An environment outage it owns is continued automatically in a fresh session.
      await expect(nativeCompletionFeedback(db, value.runId, { ...self, blocker: { ...self.blocker!, reasonCode: "tool_unavailable" } }))
        .resolves.toContain("Blocker report accepted");
      await monitor(value);
      await expect(nativeCompletionFeedback(db, value.runId, self)).resolves.toContain("Blocker report accepted");

      const dependent = await fixture();
      await dependency(dependent);
      await expect(nativeCompletionFeedback(db, dependent.runId, self)).resolves.toContain("unresolved dependencies");

      const carded = await fixture();
      const card = await question(carded);
      await expect(nativeCompletionFeedback(db, carded.runId, self)).resolves.toContain(`Pending request: ${card.id}`);
    });

    it("leaves person-owned blockers to the human request check", async () => {
      const value = await fixture();
      await expect(nativeCompletionFeedback(db, value.runId, blocked({ kind: "user", name: "Release owner" }, "waiting for rollout")))
        .rejects.toThrow("request_human_input");
      await expect(nativeCompletionFeedback(db, value.runId, blocked({ kind: "user", name: "Release owner" }, "waiting for rollout")))
        .rejects.not.toThrow("names nothing that will wake the task");
    });
  });
});

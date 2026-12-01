import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  approvals,
  companies,
  createDb,
  issueApprovals,
  issueExecutionDecisions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { queryDeliveryLifecycleSnapshot } from "../services/delivery-lifecycle-metrics.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres approval metrics tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const HOUR = 3_600_000;

describeEmbeddedPostgres("delivery lifecycle approval metrics SQL", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-approval-metrics-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueExecutionDecisions);
    await db.delete(issueApprovals);
    await db.delete(approvals);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("measures pending waits from stage (re-)entry and decision turnaround from append-only sources", async () => {
    const now = Date.now();
    const at = (hoursAgo: number) => new Date(now - hoursAgo * HOUR);
    const companyId = randomUUID();
    const agentId = randomUUID();
    const stageA = randomUUID();
    const stageB = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Approvals Co", issuePrefix: `A${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Reviewer", role: "engineer", status: "idle", adapterType: "codex_local" });

    const pendingState = (stageId: string) => ({
      status: "pending",
      currentStageId: stageId,
      currentStageType: "approval",
      currentParticipant: { type: "user", userId: "board-user" },
    });

    // High-priority issue: created long ago, moved from stage A into Board stage B 2h ago.
    const highIssue = randomUUID();
    // Low-priority issue: entered stage B 10h ago, got changes requested 8h ago, re-entered 1h ago.
    const lowIssue = randomUUID();
    // Agent-reviewed issue: never counted as a Board approval.
    const agentIssue = randomUUID();
    // Hidden issue: excluded by execution visibility.
    const hiddenIssue = randomUUID();
    await db.insert(issues).values([
      { id: highIssue, companyId, title: "High", status: "in_review", priority: "high", executionState: pendingState(stageB), createdAt: at(48) },
      { id: lowIssue, companyId, title: "Low", status: "in_review", priority: "low", executionState: pendingState(stageB), createdAt: at(48) },
      {
        id: agentIssue,
        companyId,
        title: "Agent review",
        status: "in_review",
        priority: "high",
        executionState: { ...pendingState(stageA), currentStageType: "review", currentParticipant: { type: "agent", agentId } },
      },
      { id: hiddenIssue, companyId, title: "Hidden", status: "in_review", priority: "high", executionState: pendingState(stageB), hiddenAt: at(1) },
    ]);

    const issueEvent = (issueId: string, hoursAgo: number, executionState: Record<string, unknown>) => ({
      companyId,
      actorType: "system",
      actorId: "system",
      action: "issue.updated",
      entityType: "issue",
      entityId: issueId,
      details: { executionState },
      createdAt: at(hoursAgo),
    });
    await db.insert(activityLog).values([
      issueEvent(highIssue, 5, pendingState(stageA)),
      issueEvent(highIssue, 2, pendingState(stageB)),
      issueEvent(highIssue, 1.5, pendingState(stageB)), // later no-op update must not reset entry
      issueEvent(lowIssue, 10, pendingState(stageB)),
      issueEvent(lowIssue, 8, { ...pendingState(stageB), status: "changes_requested" }),
      issueEvent(lowIssue, 1, pendingState(stageB)),
    ]);

    await db.insert(issueExecutionDecisions).values([
      // Board requested changes after 2h on stage B (entered 10h ago, decided 8h ago).
      { companyId, issueId: lowIssue, stageId: stageB, stageType: "approval", actorUserId: "board-user", outcome: "changes_requested", body: "rework", createdAt: at(8) },
      // Agent decisions are not Board approvals.
      { companyId, issueId: agentIssue, stageId: stageA, stageType: "review", actorAgentId: agentId, outcome: "approved", body: "lgtm", createdAt: at(1) },
    ]);

    // Governance: pending hire linked to a critical issue, resubmitted 30m ago.
    const pendingApproval = randomUUID();
    const decidedApproval = randomUUID();
    const criticalIssue = randomUUID();
    await db.insert(issues).values({ id: criticalIssue, companyId, title: "Critical", status: "todo", priority: "critical" });
    await db.insert(approvals).values([
      { id: pendingApproval, companyId, type: "hire_agent", status: "pending", payload: {}, createdAt: at(3) },
      { id: decidedApproval, companyId, type: "approve_ceo_strategy", status: "approved", payload: {}, createdAt: at(4) },
    ]);
    await db.insert(issueApprovals).values({ companyId, issueId: criticalIssue, approvalId: pendingApproval });
    const approvalEvent = (approvalId: string, action: string, hoursAgo: number) => ({
      companyId,
      actorType: "user",
      actorId: "board-user",
      action,
      entityType: "approval",
      entityId: approvalId,
      details: {},
      createdAt: at(hoursAgo),
    });
    await db.insert(activityLog).values([
      approvalEvent(pendingApproval, "approval.revision_requested", 2),
      approvalEvent(pendingApproval, "approval.resubmitted", 0.5),
      approvalEvent(decidedApproval, "approval.approved", 1),
    ]);

    const snap = await queryDeliveryLifecycleSnapshot(db);
    const pending = (snap.approvalsPending ?? []).filter((row) => row.company_id === companyId);
    const byKey = new Map(pending.map((row) => [`${row.kind}/${row.priority}`, row]));
    expect([...byKey.keys()].sort()).toEqual(["board_stage/high", "board_stage/low", "governance/critical"]);
    expect(byKey.get("board_stage/high")!.cnt).toBe(1);
    expect(byKey.get("board_stage/high")!.oldest_waiting_seconds).toBeGreaterThan(2 * 3600 - 60);
    expect(byKey.get("board_stage/high")!.oldest_waiting_seconds).toBeLessThan(2 * 3600 + 60);
    // Re-entry after changes requested resets the wait (1h, not 10h).
    expect(byKey.get("board_stage/low")!.oldest_waiting_seconds).toBeGreaterThan(3600 - 60);
    expect(byKey.get("board_stage/low")!.oldest_waiting_seconds).toBeLessThan(3600 + 60);
    // Governance waits restart on resubmission (30m, not 3h).
    expect(byKey.get("governance/critical")!.oldest_waiting_seconds).toBeGreaterThan(1800 - 60);
    expect(byKey.get("governance/critical")!.oldest_waiting_seconds).toBeLessThan(1800 + 60);

    const decisions = (snap.approvalDecisions ?? []).filter((row) => row.company_id === companyId);
    const decisionByKey = new Map(decisions.map((row) => [`${row.kind}/${row.outcome}`, row]));
    expect([...decisionByKey.keys()].sort()).toEqual([
      "board_stage/changes_requested",
      "governance/approved",
      "governance/changes_requested",
    ]);

    const boardRework = decisionByKey.get("board_stage/changes_requested")!;
    expect(boardRework.cnt).toBe(1);
    expect(boardRework.wait_count).toBe(1);
    expect(boardRework.wait_sum_seconds).toBeCloseTo(2 * 3600, -1);
    expect(boardRework.wait_buckets).toEqual([0, 0, 0, 1, 1, 1, 1]);

    const governanceApproved = decisionByKey.get("governance/approved")!;
    expect(governanceApproved.cnt).toBe(1);
    expect(governanceApproved.wait_sum_seconds).toBeCloseTo(3 * 3600, -1);
    expect(governanceApproved.wait_buckets).toEqual([0, 0, 0, 1, 1, 1, 1]);

    const governanceRevision = decisionByKey.get("governance/changes_requested")!;
    expect(governanceRevision.cnt).toBe(1);
    expect(governanceRevision.wait_sum_seconds).toBeCloseTo(3600, -1);
    expect(governanceRevision.wait_buckets).toEqual([0, 0, 1, 1, 1, 1, 1]);
  });
});

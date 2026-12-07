import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb } from "@paperclipai/db";
import { loadReviewEscalationManager } from "../services/review-escalation-manager.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("review loop escalation manager resolution", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-review-escalation-");
    db = createDb(temporary.connectionString);
  }, 30_000);
  afterAll(async () => { await temporary?.cleanup(); });

  async function fixture(managerStatus: string | null) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Escalation fixture", issuePrefix: `E${companyId.slice(0, 6)}` });
    const insertAgent = (name: string, status = "idle", reportsTo: string | null = null) => db.insert(agents).values({
      companyId, name, role: "worker", adapterType: "process", adapterConfig: {}, status, reportsTo,
    }).returning().then((rows) => rows[0]!);
    const manager = managerStatus ? await insertAgent("CTO", managerStatus) : null;
    const implementer = await insertAgent("Engineer", "idle", manager?.id ?? null);
    const reviewer = await insertAgent("Code Reviewer");
    const executionState = {
      status: "pending",
      currentStageId: randomUUID(),
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: reviewer.id, userId: null },
      returnAssignee: { type: "agent", agentId: implementer.id, userId: null },
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    };
    return { companyId, manager, implementer, reviewer, executionState };
  }

  it("resolves an active manager of the return assignee for the reviewer's decision", async () => {
    const { companyId, manager, reviewer, executionState } = await fixture("idle");
    expect(await loadReviewEscalationManager(db, { companyId, executionState, actorAgentId: reviewer.id })).toEqual({
      reviewEscalationManager: { type: "agent", agentId: manager!.id, userId: null },
    });
  });

  it.each(["paused", "terminated", "pending_approval"])("returns no manager when the manager is %s", async (status) => {
    const { companyId, reviewer, executionState } = await fixture(status);
    expect(await loadReviewEscalationManager(db, { companyId, executionState, actorAgentId: reviewer.id })).toEqual({
      reviewEscalationManager: null,
    });
  });

  it("returns no manager when the return assignee reports to nobody", async () => {
    const { companyId, reviewer, executionState } = await fixture(null);
    expect(await loadReviewEscalationManager(db, { companyId, executionState, actorAgentId: reviewer.id })).toEqual({
      reviewEscalationManager: null,
    });
  });

  it("skips the lookup when the actor is not the pending agent participant", async () => {
    const { companyId, implementer, executionState } = await fixture("idle");
    expect(await loadReviewEscalationManager(db, { companyId, executionState, actorAgentId: implementer.id })).toEqual({});
    expect(await loadReviewEscalationManager(db, { companyId, executionState, actorAgentId: null })).toEqual({});
    expect(await loadReviewEscalationManager(db, {
      companyId,
      executionState: { ...executionState, status: "changes_requested" },
      actorAgentId: executionState.currentParticipant.agentId,
    })).toEqual({});
  });
});

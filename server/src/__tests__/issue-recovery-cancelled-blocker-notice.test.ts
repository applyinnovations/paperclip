import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { agentWakeupRequests, issueComments } from "@paperclipai/db";
import { ISSUE_BLOCKER_CANCELLED_WAKE_REASON } from "@paperclipai/shared";
import { issueService } from "../services/issues.js";
import { notifyIssueRecovery } from "../services/issue-recovery-notifications.js";
import { describeIssueRecovery, issueRecoveryFixture } from "./issue-recovery.test-fixture.js";

describeIssueRecovery("issue recovery blocker-cancelled notices", () => {
  const state = issueRecoveryFixture();
  const { start, fixture, settled } = state;
  it("tells the agent owner of an issue whose blocker is cancelled, once per cancel (APP-1133)", async () => {
    const f = await fixture();
    const svc = issueService(state.db);
    const blocker = await svc.create(f.companyId, { title: "Old plan", status: "todo" });
    const dependent = await svc.create(f.companyId, { title: "Depends on the plan", status: "blocked",
      assigneeAgentId: f.agentId, blockedByIssueIds: [blocker.id] });
    await start(); await settled();
    const cancelWakes = () => state.db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.reason, ISSUE_BLOCKER_CANCELLED_WAKE_REASON));
    expect(await cancelWakes()).toHaveLength(0);
    await svc.update(blocker.id, { status: "cancelled" });
    await settled();
    const wakes = await cancelWakes();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ agentId: f.agentId, payload: { issueId: dependent.id, cancelledBlockerIssueId: blocker.id } });
    const notes = (await state.db.select().from(issueComments).where(eq(issueComments.issueId, dependent.id)))
      .filter(comment => comment.body.includes("was cancelled"));
    expect(notes).toHaveLength(1);
    // A later company signal finds nothing new to say.
    await state.db.transaction(tx => notifyIssueRecovery(tx, { companyId: f.companyId }));
    await settled();
    expect(await cancelWakes()).toHaveLength(1);
  });
});

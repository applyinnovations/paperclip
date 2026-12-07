import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { expect, it } from "vitest";
import { activityLog, agents, authUsers, issueComments, issues } from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import { deriveIssueUserContext, issueService } from "../services/issues.js";
import { describeEmbeddedPostgres, resetCompanyIssueFixtures, routeApp, seedCompanyWithBoardAccess, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

// list() adds the user's read fields when a user filter is present. The
// declared return type collapses that union to the base row.
type IssueRowForUser = Awaited<ReturnType<ReturnType<typeof issueService>["list"]>>[number] & ReturnType<typeof deriveIssueUserContext>;

describeEmbeddedPostgres("human assignee unread comments", () => {
  const ctx = useEmbeddedPostgres("paperclip-assignee-unread-", {
    resetEach: async db => {
      await db.delete(activityLog);
      await db.delete(issues);
      await db.delete(agents);
      await resetCompanyIssueFixtures(db);
      await db.delete(authUsers);
    },
  });

  it.each([false, true])("keeps another human's real comment unread through recency updates (prior read: %s)", async priorRead => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Assigned human task");
    const otherCompany = await seedCompanyWithBoardAccess(ctx.db, "Unrelated company");
    const svc = issueService(ctx.db), app = routeApp(ctx.db, actor, issueRoutes);
    const issue = await svc.create(companyId, {
      title: "Human inbox comment", status: "in_progress", createdByUserId: userId, assigneeUserId: userId,
    });
    if (priorRead) await request(app).post(`/api/issues/${issue.id}/read`).send({}).expect(200);
    const comment = await svc.addComment(issue.id, "Another human supplied an update", { userId: `author-${randomUUID()}` });
    const [afterComment] = await ctx.db.select().from(issues).where(eq(issues.id, issue.id));
    // Exercise the real insert and recency update. No historical timestamps or
    // mocked comment state hide the ordering that used to clear unread status.
    expect(afterComment!.updatedAt.getTime()).toBeGreaterThanOrEqual(new Date(comment.createdAt).getTime());
    const path = `/api/companies/${companyId}/issues`;
    const expectUnread = async (unread: boolean) => {
      for (const projection of ["", "&view=rows", "&view=index"]) {
        const result = await request(app).get(`${path}?q=${encodeURIComponent(issue.title)}&touchedByUserId=me&limit=100${projection}`).expect(200);
        expect(result.body).toHaveLength(1);
        expect(result.body[0].isUnreadForMe).toBe(unread);
        const filtered = await request(app).get(`${path}?q=${encodeURIComponent(issue.title)}&unreadForUserId=me&limit=100${projection}`).expect(200);
        expect(filtered.body.map((row: { id: string }) => row.id)).toEqual(unread ? [issue.id] : []);
      }
      expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(unread ? 1 : 0);
      expect(await svc.unreadInboxIssueIds(companyId, userId, sql<boolean>`true`)).toEqual(unread ? [issue.id] : []);
    };
    await expectUnread(true);
    // Legacy compact responses have a short TTL. Check their SQL projection
    // once; immediate mutation readback belongs to ordinary/rows/index.
    const compact = await request(app).get(`${path}?q=${encodeURIComponent(issue.title)}&touchedByUserId=me&view=compact`).expect(200);
    expect(compact.body[0].isUnreadForMe).toBe(true);
    const derived = deriveIssueUserContext(afterComment!, userId, {
      myLastCommentAt: null, myLastReadAt: null, lastExternalCommentAt: comment.createdAt,
    });
    expect(derived.isUnreadForMe).toBe(true);
    await request(app).post(`/api/issues/${issue.id}/read`).send({}).expect(200);
    await expectUnread(false);
    await request(app).delete(`/api/issues/${issue.id}/read`).expect(200);
    await expectUnread(true);
    await svc.addComment(issue.id, "I have read this update", { userId });
    await expectUnread(false);
    await request(app).get(`/api/companies/${otherCompany.companyId}/issues?unreadForUserId=me`).expect(403);
    expect(await svc.countUnreadTouchedByUser(otherCompany.companyId, userId)).toBe(0);
  });

  it("shows existing comments as unread when a task is subsequently assigned to a human", async () => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "New assignment");
    const svc = issueService(ctx.db), app = routeApp(ctx.db, actor, issueRoutes);
    const issue = await svc.create(companyId, { title: "Assigned after discussion", status: "backlog" });
    await svc.addComment(issue.id, "Context written before assignment", { userId: `author-${randomUUID()}` });
    await request(app).patch(`/api/issues/${issue.id}`).send({ assigneeUserId: userId, status: "in_progress" }).expect(200);
    const result = await request(app).get(`/api/companies/${companyId}/issues?q=${encodeURIComponent(issue.title)}&unreadForUserId=me`).expect(200);
    expect(result.body.map((row: { id: string }) => row.id)).toEqual([issue.id]);
    expect(result.body[0].isUnreadForMe).toBe(true);
    await request(app).post(`/api/issues/${issue.id}/read`).send({}).expect(200);
    expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(0);
  });

  it("excludes deleted external comments but retains the historical touch from a deleted own reply", async () => {
    const { companyId, userId } = await seedCompanyWithBoardAccess(ctx.db, "Deleted comment controls");
    const svc = issueService(ctx.db);
    const issue = await svc.create(companyId, {
      title: "Deleted inbox activity", status: "in_progress", assigneeUserId: userId,
    });
    const authorId = `author-${randomUUID()}`;
    const first = await svc.addComment(issue.id, "Keep this live update", { userId: authorId });
    const second = await svc.addComment(issue.id, "Remove this later update", { userId: authorId });
    const observation = async () => {
      const [row] = await svc.list(companyId, { touchedByUserId: userId }) as IssueRowForUser[];
      return { row, count: await svc.countUnreadTouchedByUser(companyId, userId) };
    };
    await svc.tombstoneComment(second.id, { actorType: "user", userId });
    expect((await observation()).count).toBe(1);
    expect((await observation()).row!.lastExternalCommentAt).toEqual(new Date(first.createdAt));
    await svc.tombstoneComment(first.id, { actorType: "user", userId });
    const removed = await observation();
    expect(removed.count).toBe(0);
    expect(removed.row!.isUnreadForMe).toBe(false);
    expect(removed.row!.lastExternalCommentAt).toBeNull();
    await svc.addComment(issue.id, "New live activity", { userId: authorId });
    expect((await observation()).count).toBe(1);
    const ownReply = await svc.addComment(issue.id, "I saw the live update", { userId });
    expect((await observation()).count).toBe(0);
    await svc.tombstoneComment(ownReply.id, { actorType: "user", userId });
    const seen = await observation();
    expect(seen.count).toBe(0);
    expect(seen.row!.isUnreadForMe).toBe(false);
    expect(seen.row!.myLastTouchAt).toEqual(new Date(ownReply.createdAt));
  });

  it("keeps routine agent comments on agent-owned issues out of unread, but not mentions or human replies", async () => {
    const { companyId, userId } = await seedCompanyWithBoardAccess(ctx.db, "Agent-owned noise");
    const [agent] = await ctx.db.insert(agents).values({ companyId, name: "Builder", role: "engineer", status: "idle", adapterType: "codex_local" }).returning();
    const agentId = agent!.id;
    const names = ["routine", "mention", "otherMention", "humanReply", "humanAssigned", "awaitingMe", "awaitingOther", "systemNote"] as const;
    const ids = Object.fromEntries(names.map(name => [name, randomUUID()])) as Record<(typeof names)[number], string>;
    const stage = (participantUserId: string) => ({ status: "pending", currentStageId: randomUUID(), currentStageIndex: 0, currentStageType: "review",
      currentParticipant: { type: "user", agentId: null, userId: participantUserId }, returnAssignee: null, reviewRequest: null,
      completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null, completionRequested: true, cycleDecisionIds: [] });
    const created = new Date("2026-01-01T00:00:00Z"), commented = new Date("2026-01-02T00:00:00Z");
    await ctx.db.insert(issues).values(names.map(name => ({
      id: ids[name], companyId, title: name, createdByUserId: userId, createdAt: created, updatedAt: created,
      status: name.startsWith("awaiting") ? "in_review" as const : "in_progress" as const,
      assigneeAgentId: name === "humanAssigned" ? null : agentId,
      assigneeUserId: name === "humanAssigned" ? userId : null,
      executionState: name === "awaitingMe" ? stage(userId) : name === "awaitingOther" ? stage("someone-else") : null,
    })));
    const body: Record<(typeof names)[number], string> = {
      routine: "Pushed the fix.", mention: `Ready for you, [@Board](user://${userId}).`, otherMention: "Ping [@Other](user://someone-else).",
      humanReply: "", humanAssigned: "Pushed the fix.", awaitingMe: "Ready for review.", awaitingOther: "Ready for review.", systemNote: "",
    };
    await ctx.db.insert(issueComments).values(names.map(name => name === "humanReply"
      ? { companyId, issueId: ids[name], authorUserId: "other-human", body: "I looked at this.", createdAt: commented }
      : name === "systemNote"
        ? { companyId, issueId: ids[name], body: "Run recovered.", createdAt: commented }
        : { companyId, issueId: ids[name], authorAgentId: agentId, body: body[name], createdAt: commented }));
    const svc = issueService(ctx.db);
    const expected = [ids.mention, ids.humanReply, ids.humanAssigned, ids.awaitingMe].sort();
    expect((await svc.unreadInboxIssueIds(companyId, userId, sql<boolean>`true`)).sort()).toEqual(expected);
    expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(expected.length);
    const rows = await svc.list(companyId, { touchedByUserId: userId }) as IssueRowForUser[];
    expect(rows.filter(row => row.isUnreadForMe).map(row => row.id).sort()).toEqual(expected);
    // Handing the issue to a human makes the agent's earlier comment count again.
    await ctx.db.update(issues).set({ assigneeAgentId: null, assigneeUserId: userId }).where(eq(issues.id, ids.routine));
    expect((await svc.unreadInboxIssueIds(companyId, userId, sql<boolean>`true`)).sort()).toEqual([...expected, ids.routine].sort());
  });

});

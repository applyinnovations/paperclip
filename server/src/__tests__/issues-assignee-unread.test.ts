import { randomUUID } from "node:crypto";
import { and, eq, sql, type SQL } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { activityLog, agents, authUsers, issueComments, issues } from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import { sidebarBadgeRoutes } from "../routes/sidebar-badges.js";
import { activityService } from "../services/activity.js";
import { agentActionAuditService } from "../services/agent-action-audit.js";
import { readUserCommentStatsForIssues } from "../services/issue-comment-stats.js";
import { ISSUE_USER_HANDOFF_ACTION } from "../services/issue-participation.js";
import { listIssueNavigationState } from "../services/issue-summaries.js";
import { deriveIssueUserContext, issueService, unreadForUserCondition } from "../services/issues.js";
import { publishLiveEvent } from "../services/live-events.js";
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
      title: "Deleted inbox activity", status: "in_progress", assigneeUserId: userId, createdByUserId: userId,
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

  describe("handoffs to a human (APP-3845)", () => {
    const setup = async (name: string) => {
      const seeded = await seedCompanyWithBoardAccess(ctx.db, name);
      const agentId = randomUUID();
      await ctx.db.insert(agents).values({
        id: agentId, companyId: seeded.companyId, name: "Handoff agent", role: "engineer", status: "idle", adapterType: "codex_local",
      });
      const svc = issueService(ctx.db);
      const app = routeApp(ctx.db, seeded.actor, issueRoutes, sidebarBadgeRoutes);
      const handoffRows = (issueId: string) =>
        ctx.db.select().from(activityLog).where(and(
          eq(activityLog.companyId, seeded.companyId),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, issueId),
          eq(activityLog.action, ISSUE_USER_HANDOFF_ACTION),
        ));
      // SQL (list, filter, count, unreadInboxIssueIds, navigation summaries) and
      // the TS fallback driven by the row loader must agree on every state.
      const observe = async (issueId: string) => {
        const rows = await svc.list(seeded.companyId, { touchedByUserId: seeded.userId, issueIds: [issueId] }) as IssueRowForUser[];
        expect(rows).toHaveLength(1);
        const row = rows[0]!;
        const [loadedStats] = await readUserCommentStatsForIssues(
          ctx.db,
          seeded.companyId,
          seeded.userId,
          [issueId],
          50,
          (facts, unreadOptions) => unreadForUserCondition(seeded.companyId, seeded.userId, facts, unreadOptions),
        );
        const [archive] = await ctx.db.execute<{ archived_at: Date }>(sql`
          select archived_at from issue_inbox_archives
          where company_id = ${seeded.companyId} and issue_id = ${issueId} and user_id = ${seeded.userId}`);
        // Omit `isUnreadForMe` so `deriveIssueUserContext` evaluates the TS rule.
        const derived = deriveIssueUserContext(row, seeded.userId, {
          myLastCommentAt: loadedStats!.myLastCommentAt,
          myLastReadAt: loadedStats!.myLastReadAt,
          lastExternalCommentAt: loadedStats!.lastExternalCommentAt,
          assigneeUserAssignedAt: loadedStats!.assigneeUserAssignedAt,
          assigneeUserAssignedByUserId: loadedStats!.assigneeUserAssignedByUserId,
          inboxArchivedAt: archive?.archived_at ?? null,
        });
        expect(derived.isUnreadForMe).toBe(row.isUnreadForMe);
        expect(derived.myLastTouchAt).toEqual(row.myLastTouchAt);
        const filtered = await svc.list(seeded.companyId, { unreadForUserId: seeded.userId, issueIds: [issueId] });
        expect(filtered.map((r) => r.id)).toEqual(row.isUnreadForMe ? [issueId] : []);
        const navigation = await listIssueNavigationState(ctx.db, seeded.companyId, [issueId], sql<boolean>`true`, seeded.userId);
        expect(navigation.get(issueId)?.isUnreadForMe).toBe(row.isUnreadForMe);
        const inboxUnreadIds = await svc.unreadInboxIssueIds(seeded.companyId, seeded.userId, eq(issues.id, issueId) as SQL<boolean>);
        expect(inboxUnreadIds).toEqual(row.isUnreadForMe ? [issueId] : []);
        return row.isUnreadForMe;
      };
      const badges = async () => {
        const res = await request(app).get(`/api/companies/${seeded.companyId}/sidebar-badges`).expect(200);
        return res.body as { unreadIssueIds: string[]; unreadTouchedIssues?: number };
      };
      return { ...seeded, agentId, svc, app, handoffRows, observe, badges };
    };

    it("lights up an agent's handoff until read, and again after an agent reassigns it", async () => {
      const { companyId, userId, agentId, svc, app, handoffRows, observe, badges } = await setup("Agent handoff");
      // (a) An agent creates an issue assigned to the user, with no comments.
      const issue = await svc.create(companyId, {
        title: "Board handoff", status: "todo", createdByAgentId: agentId, assigneeUserId: userId,
      });
      const initialHandoffs = await handoffRows(issue.id);
      expect(initialHandoffs).toHaveLength(1);
      expect(initialHandoffs[0]!.details).toEqual({ assigneeUserId: userId, assignedByUserId: null });
      expect(await observe(issue.id)).toBe(true);
      expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(1);
      // (f) The sidebar badge picks it up through the same condition.
      expect((await badges()).unreadIssueIds).toEqual([issue.id]);

      // (b) The user marks it read.
      await request(app).post(`/api/issues/${issue.id}/read`).send({}).expect(200);
      expect(await observe(issue.id)).toBe(false);
      expect((await badges()).unreadIssueIds).toEqual([]);
      // Mark-unread still works on a handoff, and reading clears it again.
      await request(app).delete(`/api/issues/${issue.id}/read`).expect(200);
      expect(await observe(issue.id)).toBe(true);
      await request(app).post(`/api/issues/${issue.id}/read`).send({}).expect(200);
      expect(await observe(issue.id)).toBe(false);

      // Reassigning the same user writes nothing and is not a new handoff.
      await svc.update(issue.id, { assigneeUserId: userId, actorAgentId: agentId });
      expect(await handoffRows(issue.id)).toHaveLength(1);
      expect(await observe(issue.id)).toBe(false);

      // (c) Clearing the assignee writes nothing; reassigning back to the user writes a new handoff.
      await svc.update(issue.id, { assigneeUserId: null, assigneeAgentId: agentId, actorAgentId: agentId });
      expect(await handoffRows(issue.id)).toHaveLength(1);
      await svc.update(issue.id, { assigneeAgentId: null, assigneeUserId: userId, actorAgentId: agentId });
      expect(await handoffRows(issue.id)).toHaveLength(2);
      expect(await observe(issue.id)).toBe(true);
      expect((await badges()).unreadIssueIds).toEqual([issue.id]);

      // (e) Moving it to done clears the handoff.
      await request(app).patch(`/api/issues/${issue.id}`).send({ status: "done" }).expect(200);
      expect(await observe(issue.id)).toBe(false);
      expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(0);
      expect((await badges()).unreadIssueIds).toEqual([]);
    });

    it("does not light up the user's own assignments", async () => {
      const { companyId, userId, agentId, svc, app, handoffRows, observe, badges } = await setup("Self assignment");
      // (d) Created by the user, assigned to themselves.
      const own = await svc.create(companyId, {
        title: "My own task", status: "todo", createdByUserId: userId, assigneeUserId: userId,
      });
      const ownHandoffs = await handoffRows(own.id);
      expect(ownHandoffs).toHaveLength(1);
      expect(ownHandoffs[0]!.details).toEqual({ assigneeUserId: userId, assignedByUserId: userId });
      expect(await observe(own.id)).toBe(false);
      // (d) An existing agent-created issue the user assigns to themselves.
      const existing = await svc.create(companyId, { title: "Agent backlog item", status: "todo", createdByAgentId: agentId });
      expect(await handoffRows(existing.id)).toHaveLength(0);
      await request(app).patch(`/api/issues/${existing.id}`).send({ assigneeUserId: userId }).expect(200);
      const selfHandoffs = await handoffRows(existing.id);
      expect(selfHandoffs).toHaveLength(1);
      expect(selfHandoffs[0]!.details).toEqual({ assigneeUserId: userId, assignedByUserId: userId });
      expect(await observe(existing.id)).toBe(false);
      expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(0);
      expect((await badges()).unreadIssueIds).toEqual([]);
    });

    it("resurfaces an archived issue on a later handoff but not before it", async () => {
      const { companyId, userId, agentId, svc, app, observe, badges } = await setup("Archived handoff");
      const issue = await svc.create(companyId, {
        title: "Archived handoff", status: "todo", createdByAgentId: agentId, assigneeUserId: userId,
      });
      expect(await observe(issue.id)).toBe(true);
      expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(1);
      await request(app).post(`/api/issues/${issue.id}/inbox-archive`).send({}).expect(200);
      // Archiving after the handoff clears it from unread and Mine.
      expect(await observe(issue.id)).toBe(false);
      expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(0);
      expect((await badges()).unreadIssueIds).toEqual([]);
      expect(await svc.list(companyId, {
        touchedByUserId: userId,
        inboxArchivedByUserId: userId,
        touchedCandidates: "participation",
      })).toEqual([]);

      await svc.update(issue.id, { assigneeUserId: null, assigneeAgentId: agentId, actorAgentId: agentId });
      await svc.update(issue.id, { assigneeAgentId: null, assigneeUserId: userId, actorAgentId: agentId });
      // Direct service writes bypass the HTTP route's activity.logged cache invalidation.
      publishLiveEvent({ companyId, type: "activity.logged", payload: { entityType: "issue", action: "issue.updated" } });
      expect(await observe(issue.id)).toBe(true);
      expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(1);
      expect((await badges()).unreadIssueIds).toEqual([issue.id]);
      const resurfacedMine = await svc.list(companyId, {
        touchedByUserId: userId,
        inboxArchivedByUserId: userId,
        touchedCandidates: "participation",
      });
      expect(resurfacedMine.map((r) => r.id)).toEqual([issue.id]);
    });

    it("falls back to created_at / created_by_user_id when no handoff row exists", async () => {
      const { companyId, userId, agentId, svc, app, observe, badges } = await setup("No handoff row fallback");
      const agentHandoff = await svc.create(companyId, {
        title: "Legacy agent handoff", status: "todo", createdByAgentId: agentId, assigneeUserId: userId,
      });
      const otherHumanHandoff = await svc.create(companyId, {
        title: "Legacy human handoff", status: "todo", createdByUserId: `other-${randomUUID()}`, assigneeUserId: userId,
      });
      const selfCreated = await svc.create(companyId, {
        title: "Legacy own task", status: "todo", createdByUserId: userId, assigneeUserId: userId,
      });
      // Remove all handoff rows to simulate pre-rollout issues.
      await ctx.db.delete(activityLog).where(and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.action, ISSUE_USER_HANDOFF_ACTION),
      ));
      expect(await observe(agentHandoff.id)).toBe(true);
      expect(await observe(otherHumanHandoff.id)).toBe(true);
      expect(await observe(selfCreated.id)).toBe(false);
      expect((await badges()).unreadIssueIds.sort()).toEqual([agentHandoff.id, otherHumanHandoff.id].sort());
      // Marking a legacy handoff read still clears it.
      await request(app).post(`/api/issues/${agentHandoff.id}/read`).send({}).expect(200);
      expect(await observe(agentHandoff.id)).toBe(false);
    });

    it("hides internal issue.user_handoff rows from user-facing activity and audit feeds", async () => {
      const { companyId, userId, agentId, svc } = await setup("Activity feed hiding");
      const issue = await svc.create(companyId, {
        title: "Handoff hidden from feed", status: "todo", createdByAgentId: agentId, assigneeUserId: userId,
      });
      const activity = activityService(ctx.db);
      const companyFeed = await activity.list({ companyId });
      const issueFeed = await activity.forIssue(issue.id, 50, companyId);
      const auditFeed = await agentActionAuditService(ctx.db).list({ companyId, actorScope: "all", limit: 50 });
      expect(companyFeed.some((row) => row.action === ISSUE_USER_HANDOFF_ACTION)).toBe(false);
      expect(issueFeed.some((row) => row.action === ISSUE_USER_HANDOFF_ACTION)).toBe(false);
      expect(auditFeed.items.some((row) => row.action === ISSUE_USER_HANDOFF_ACTION)).toBe(false);
    });
  });

});

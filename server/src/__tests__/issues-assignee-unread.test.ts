import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { activityLog, agents, authUsers, issues } from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import { sidebarBadgeRoutes } from "../routes/sidebar-badges.js";
import { listIssueNavigationState } from "../services/issue-summaries.js";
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

  describe("handoffs to a human (APP-3845)", () => {
    const setup = async (name: string) => {
      const seeded = await seedCompanyWithBoardAccess(ctx.db, name);
      const agentId = randomUUID();
      await ctx.db.insert(agents).values({
        id: agentId, companyId: seeded.companyId, name: "Handoff agent", role: "engineer", status: "idle", adapterType: "codex_local",
      });
      const svc = issueService(ctx.db);
      const app = routeApp(ctx.db, seeded.actor, issueRoutes, sidebarBadgeRoutes);
      // SQL (filter, count, sidebar) and the TS fallback must agree on every state.
      const observe = async (issueId: string) => {
        const rows = await svc.list(seeded.companyId, { touchedByUserId: seeded.userId, issueIds: [issueId] }) as IssueRowForUser[];
        expect(rows).toHaveLength(1);
        const row = rows[0]!;
        const [readState] = await ctx.db.execute<{ last_read_at: Date | null }>(sql`
          select max(last_read_at) as last_read_at from issue_read_states
          where issue_id = ${issueId} and user_id = ${seeded.userId}`);
        const derived = deriveIssueUserContext(row, seeded.userId, {
          myLastCommentAt: null,
          myLastReadAt: readState?.last_read_at ?? null,
          lastExternalCommentAt: row.lastExternalCommentAt,
        });
        expect(derived.isUnreadForMe).toBe(row.isUnreadForMe);
        const filtered = await svc.list(seeded.companyId, { unreadForUserId: seeded.userId, issueIds: [issueId] });
        expect(filtered.map((r) => r.id)).toEqual(row.isUnreadForMe ? [issueId] : []);
        // The batched navigation summaries apply the same rule.
        const navigation = await listIssueNavigationState(ctx.db, seeded.companyId, [issueId], sql<boolean>`true`, seeded.userId);
        expect(navigation.get(issueId)?.isUnreadForMe).toBe(row.isUnreadForMe);
        return row.isUnreadForMe;
      };
      const badges = async () => {
        const res = await request(app).get(`/api/companies/${seeded.companyId}/sidebar-badges`).expect(200);
        return res.body as { unreadIssueIds: string[]; unreadTouchedIssues?: number };
      };
      return { ...seeded, agentId, svc, app, observe, badges };
    };

    it("lights up an agent's handoff until read, and again after an agent reassigns it", async () => {
      const { companyId, userId, agentId, svc, app, observe, badges } = await setup("Agent handoff");
      // (a) An agent creates an issue assigned to the user, with no comments.
      const issue = await svc.create(companyId, {
        title: "Board handoff", status: "todo", createdByAgentId: agentId, assigneeUserId: userId,
      });
      const [stored] = await ctx.db.select().from(issues).where(eq(issues.id, issue.id));
      expect(stored!.assigneeUserAssignedAt).toBeInstanceOf(Date);
      expect(stored!.assigneeUserAssignedByUserId).toBeNull();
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

      // Reassigning the same user is not a new handoff.
      await svc.update(issue.id, { assigneeUserId: userId, actorAgentId: agentId });
      expect(await observe(issue.id)).toBe(false);

      // (c) An agent reassigns the previously read issue back to the user.
      await svc.update(issue.id, { assigneeUserId: null, assigneeAgentId: agentId, actorAgentId: agentId });
      const [cleared] = await ctx.db.select().from(issues).where(eq(issues.id, issue.id));
      expect(cleared!.assigneeUserAssignedAt).toBeNull();
      expect(cleared!.assigneeUserAssignedByUserId).toBeNull();
      await svc.update(issue.id, { assigneeAgentId: null, assigneeUserId: userId, actorAgentId: agentId });
      expect(await observe(issue.id)).toBe(true);
      expect((await badges()).unreadIssueIds).toEqual([issue.id]);

      // (e) Moving it to done clears the handoff.
      await svc.update(issue.id, { status: "done" });
      expect(await observe(issue.id)).toBe(false);
      expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(0);
    });

    it("does not light up the user's own assignments", async () => {
      const { companyId, userId, agentId, svc, app, observe, badges } = await setup("Self assignment");
      // (d) Created by the user, assigned to themselves.
      const own = await svc.create(companyId, {
        title: "My own task", status: "todo", createdByUserId: userId, assigneeUserId: userId,
      });
      const [stored] = await ctx.db.select().from(issues).where(eq(issues.id, own.id));
      expect(stored!.assigneeUserAssignedByUserId).toBe(userId);
      expect(await observe(own.id)).toBe(false);
      // (d) An existing agent-created issue the user assigns to themselves.
      const existing = await svc.create(companyId, { title: "Agent backlog item", status: "todo", createdByAgentId: agentId });
      await request(app).patch(`/api/issues/${existing.id}`).send({ assigneeUserId: userId }).expect(200);
      expect(await observe(existing.id)).toBe(false);
      expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(0);
      expect((await badges()).unreadIssueIds).toEqual([]);
    });

    it("resurfaces an archived issue on a later handoff but not before it", async () => {
      const { companyId, userId, agentId, svc, app, badges } = await setup("Archived handoff");
      const issue = await svc.create(companyId, {
        title: "Archived handoff", status: "todo", createdByAgentId: agentId, assigneeUserId: userId,
      });
      expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(1);
      await request(app).post(`/api/issues/${issue.id}/inbox-archive`).send({}).expect(200);
      // Archiving after the handoff clears it from unread, not only from view.
      expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(0);
      expect((await badges()).unreadIssueIds).toEqual([]);
      const [archive] = await ctx.db.execute<{ archived_at: Date }>(sql`
        select archived_at from issue_inbox_archives where issue_id = ${issue.id} and user_id = ${userId}`);
      const [row] = await ctx.db.select().from(issues).where(eq(issues.id, issue.id));
      expect(deriveIssueUserContext(row!, userId, {
        myLastCommentAt: null, myLastReadAt: null, lastExternalCommentAt: null, inboxArchivedAt: archive!.archived_at,
      }).isUnreadForMe).toBe(false);
      await svc.update(issue.id, { assigneeUserId: null, assigneeAgentId: agentId, actorAgentId: agentId });
      await svc.update(issue.id, { assigneeAgentId: null, assigneeUserId: userId, actorAgentId: agentId });
      expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(1);
      expect((await badges()).unreadIssueIds).toEqual([issue.id]);
      const [reassigned] = await ctx.db.select().from(issues).where(eq(issues.id, issue.id));
      expect(deriveIssueUserContext(reassigned!, userId, {
        myLastCommentAt: null, myLastReadAt: null, lastExternalCommentAt: null, inboxArchivedAt: archive!.archived_at,
      }).isUnreadForMe).toBe(true);
    });

    it("backfills existing assignments so never-read agent handoffs are unread and own assignments are read", async () => {
      const { companyId, userId, agentId, svc, app, observe } = await setup("Handoff backfill");
      const handoff = await svc.create(companyId, {
        title: "Legacy handoff", status: "todo", createdByAgentId: agentId, assigneeUserId: userId,
      });
      const own = await svc.create(companyId, {
        title: "Legacy own task", status: "todo", createdByUserId: userId, assigneeUserId: userId,
      });
      const selfAssigned = await svc.create(companyId, { title: "Legacy self-assigned", status: "todo", createdByAgentId: agentId });
      await request(app).patch(`/api/issues/${selfAssigned.id}`).send({ assigneeUserId: userId }).expect(200);
      // Rows written before the migration have no stamp.
      await ctx.db.update(issues).set({ assigneeUserAssignedAt: null, assigneeUserAssignedByUserId: null })
        .where(eq(issues.companyId, companyId));
      const migration = readFileSync(
        new URL("../../../packages/db/src/migrations/0514_romantic_king_bedlam.sql", import.meta.url), "utf8",
      );
      const backfill = migration.split("--> statement-breakpoint").at(-1)!;
      expect(backfill).toMatch(/^\s*(--.*\n)*UPDATE "issues"/);
      await ctx.db.execute(sql.raw(backfill));
      expect(await observe(handoff.id)).toBe(true);
      expect(await observe(own.id)).toBe(false);
      // The audit log attributes the later assignment to the user.
      expect(await observe(selfAssigned.id)).toBe(false);
      const [row] = await ctx.db.select().from(issues).where(eq(issues.id, selfAssigned.id));
      expect(row!.assigneeUserAssignedByUserId).toBe(userId);
    });
  });
});

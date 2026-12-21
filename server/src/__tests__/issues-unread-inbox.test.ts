import { randomUUID } from "node:crypto";
import { eq, inArray, sql, type SQL } from "drizzle-orm";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { activityLog, agents, approvals, issueApprovals, issueComments, issueInboxArchives, issueReadStates, issues, issueThreadInteractions, issueAccessGrants, projectAccessMembers, projects } from "@paperclipai/db";
import { INBOX_MINE_ACTIVE_ISSUE_STATUS_FILTER, INBOX_MINE_ISSUE_STATUS_FILTER } from "@paperclipai/shared";
import { logActivity } from "../services/activity-log.js";
import { publishLiveEvent } from "../services/live-events.js";
import { sidebarBadgeRoutes } from "../routes/sidebar-badges.js";
import { issueReadSqlCondition } from "../services/authorization.js";
import { issueService } from "../services/issues.js";
import { describeEmbeddedPostgres, routeApp, seedCompanyWithBoardAccess, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

const old = new Date("2026-01-01T00:00:00Z");
const commentAt = new Date("2026-01-02T00:00:00Z");
const newer = new Date("2026-01-03T00:00:00Z");
const readable = sql<boolean>`true`;

describeEmbeddedPostgres("Mine unread badge", () => {
  const ctx = useEmbeddedPostgres("paperclip-mine-unread-");

  it("shares badge reads, revalidates stable ETags and refreshes after activity", async () => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Badge polls");
    const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
    await ctx.db.insert(issues).values([...ids].reverse().map(id => ({
      id, companyId, title: id, createdByUserId: userId, createdAt: old, updatedAt: old,
    })));
    await ctx.db.insert(issueComments).values(ids.map(issueId => ({ companyId, issueId, body: "Reply", createdAt: commentAt })));
    const app = routeApp(ctx.db, actor, sidebarBadgeRoutes);
    const url = `/api/companies/${companyId}/sidebar-badges`;
    const selects = vi.spyOn(ctx.db, "select");
    try {
      const [first, second] = await Promise.all([request(app).get(url).expect(200), request(app).get(url).expect(200)]);
      expect(first.body.unreadIssueIds).toEqual(ids);
      const tag = first.headers.etag;
      expect(tag).toBeTruthy();
      expect(second.headers.etag).toBe(tag);
      for (const phase of ["access", "approvals", "runs", "joins", "unread", "dismissals"]) {
        expect(first.headers["server-timing"]).toMatch(new RegExp(`badges_${phase};dur=[0-9]+[.][0-9]`));
      }
      const count = selects.mock.calls.length;
      expect(count).toBeGreaterThan(0);
      selects.mockClear();
      const poll = () => request(app).get(url).set("If-None-Match", tag);
      await poll().expect(304).expect("ETag", tag);
      expect(selects).not.toHaveBeenCalled();
      publishLiveEvent({ companyId, type: "heartbeat.run.status" });
      await poll().expect(304).expect("ETag", tag);
      expect(selects).toHaveBeenCalledTimes(count);
      await ctx.db.insert(issueReadStates).values({ companyId, issueId: ids[0]!, userId, lastReadAt: newer });
      await logActivity(ctx.db, { companyId, actorType: "user", actorId: userId, entityType: "issue", entityId: ids[0]!, action: "issue.read_marked" });
      const changed = await poll().expect(200);
      expect(changed.headers.etag).not.toBe(tag);
      expect(changed.body.unreadIssueIds).toEqual(ids.slice(1));
    } finally {
      selects.mockRestore();
    }
  });

  it("ranks all visible Mine tasks before unread with canonical activity and exact ID ties", async () => {
    const { companyId, userId } = await seedCompanyWithBoardAccess(ctx.db, "Mine top100");
    const ids = Array.from({ length: 130 }, (_, index) => `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
    await ctx.db.insert(issues).values(ids.map(id => ({ id, companyId, title: id, status: "todo", createdByUserId: userId, createdAt: old, updatedAt: commentAt })));
    await ctx.db.insert(issueComments).values(ids.map(issueId => ({ companyId, issueId, body: "External", createdAt: commentAt })));
    await ctx.db.insert(issueReadStates).values(ids.slice(30).map(issueId => ({ companyId, issueId, userId, lastReadAt: newer })));
    const svc = issueService(ctx.db);
    expect(await svc.unreadInboxIssueIds(companyId, userId, readable)).toEqual([]);
    expect((await svc.unreadInboxIssueIds(companyId, userId, inArray(issues.id, ids.slice(0, 30)) as SQL<boolean>)).sort()).toEqual(ids.slice(0, 30));
    await ctx.db.insert(activityLog).values({ companyId, entityType: "issue", entityId: ids[0]!, actorType: "agent", actorId: "worker", action: "issue.updated", createdAt: newer });
    expect(await svc.unreadInboxIssueIds(companyId, userId, readable)).toEqual([ids[0]]);
    await ctx.db.insert(activityLog).values([
      { companyId, entityType: "issue", entityId: ids[1]!, actorType: "user", actorId: userId, action: "issue.read_marked", createdAt: new Date("2026-01-04") },
      { companyId, entityType: "issue", entityId: ids[2]!, actorType: "user", actorId: userId, action: "issue.recovery_action_resolved", details: { source: "source_revalidation", trigger: "read_projection" }, createdAt: new Date("2026-01-04") },
    ]);
    expect(await svc.unreadInboxIssueIds(companyId, userId, readable)).toEqual([ids[0]]);
  });

  it("keeps text activity IDs exact and company/user scoped", async () => {
    const { companyId, userId } = await seedCompanyWithBoardAccess(ctx.db, "Mine IDs");
    const other = await seedCompanyWithBoardAccess(ctx.db, "Other company");
    const ids = ["a0000000-0000-4000-8000-000000000001", "b0000000-0000-4000-8000-000000000002", randomUUID(), randomUUID(), randomUUID(), "00000000-0000-0000-0000-000000000000", randomUUID()];
    await ctx.db.insert(issues).values(ids.map(id => ({ id, companyId, title: id, originKind: "routine_execution", assigneeUserId: id === ids[6] ? userId : null, createdAt: old, updatedAt: old })));
    await ctx.db.insert(issueComments).values(ids.map(issueId => ({ companyId, issueId, body: "External", createdAt: commentAt })));
    await ctx.db.insert(activityLog).values([
      { companyId, entityType: "issue", entityId: ids[0]!.toUpperCase(), actorType: "user", actorId: userId, action: "issue.updated" },
      ...[ids[0] + "\n", ids[0] + " ", ids[0]!.replaceAll("-", ""), "{" + ids[0] + "}"].map(entityId => ({ companyId, entityType: "issue", entityId, actorType: "user", actorId: userId, action: "issue.updated" })),
      { companyId, entityType: "issue", entityId: ids[5]!, actorType: "user", actorId: userId, action: "issue.updated" },
      { companyId, entityType: "issue", entityId: "not-a-uuid", actorType: "user", actorId: userId, action: "issue.updated" },
      { companyId: other.companyId, entityType: "issue", entityId: ids[1]!, actorType: "user", actorId: userId, action: "issue.updated" },
      { companyId, entityType: "issue", entityId: ids[2]!, actorType: "user", actorId: other.userId, action: "issue.updated" },
      { companyId, entityType: "project", entityId: ids[3]!, actorType: "user", actorId: userId, action: "issue.updated" },
      { companyId, entityType: "issue", entityId: ids[4]!, actorType: "user", actorId: userId, action: "issue.updated" },
    ]);
    expect((await issueService(ctx.db).unreadInboxIssueIds(companyId, userId, readable)).sort()).toEqual([ids[4], ids[5], ids[6]].sort());
  });

  it("preserves pending request audience, self-creator, dismissal and completion rules", async () => {
    const { companyId, userId } = await seedCompanyWithBoardAccess(ctx.db, "Mine requests");
    const names = ["addressed", "selfCreator", "otherUser", "dismissed", "done", "cancelled"];
    const ids = Object.fromEntries(names.map(name => [name, randomUUID()]));
    await ctx.db.insert(issues).values(names.map(name => ({ id: ids[name]!, companyId, title: name, originKind: "routine_execution", status: name === "done" || name === "cancelled" ? name : "todo", createdAt: old, updatedAt: old })));
    await ctx.db.insert(issueThreadInteractions).values(names.map(name => ({ companyId, issueId: ids[name]!, kind: "request_confirmation", status: "pending", addresseeUserId: name === "otherUser" ? "other-user" : userId,
      createdByUserId: name === "selfCreator" ? userId : null, effectiveResolverPolicy: name === "selfCreator" ? "not_creator" as const : "human_only" as const,
      effectiveResolverPolicySource: "requested" as const, dismissedAt: name === "dismissed" ? newer : null, payload: { version: 1 as const, prompt: "Accept?" }, createdAt: commentAt })));
    const svc = issueService(ctx.db);
    // An open request is the human action that keeps a done or cancelled task,
    // even when the request is the viewer's only link to it.
    const open = [ids.addressed, ids.done, ids.cancelled].sort();
    expect((await svc.unreadInboxIssueIds(companyId, userId, readable)).sort()).toEqual(open);
    expect((await svc.list(companyId, { touchedByUserId: userId, inboxArchivedByUserId: userId, status: INBOX_MINE_ACTIVE_ISSUE_STATUS_FILTER, includeRoutineExecutions: true })).map(row => row.id).sort()).toEqual(open);
    await ctx.db.insert(issueReadStates).values({ companyId, issueId: ids.addressed!, userId, lastReadAt: newer });
    expect((await svc.unreadInboxIssueIds(companyId, userId, readable)).sort()).toEqual([ids.done, ids.cancelled].sort());
    // Resolving the request drops the terminal task from unread and Mine.
    await ctx.db.update(issueThreadInteractions).set({ status: "answered", resolvedAt: newer }).where(inArray(issueThreadInteractions.issueId, [ids.done!, ids.cancelled!]));
    expect(await svc.unreadInboxIssueIds(companyId, userId, readable)).toEqual([]);
    expect((await svc.list(companyId, { touchedByUserId: userId, inboxArchivedByUserId: userId, status: INBOX_MINE_ACTIVE_ISSUE_STATUS_FILTER, includeRoutineExecutions: true })).map(row => row.id)).toEqual([ids.addressed]);
  });

  it("keeps archive resurfacing and deleted-comment rules", async () => {
    const { companyId, userId } = await seedCompanyWithBoardAccess(ctx.db, "Mine archives");
    const names = ["archived", "humanReply", "deletedReply", "statusChange", "doneAlreadyArchived"];
    const ids = Object.fromEntries(names.map(name => [name, randomUUID()]));
    await ctx.db.insert(issues).values(names.map(name => ({ id: ids[name]!, companyId, title: name, createdByUserId: userId, status: name === "doneAlreadyArchived" ? "done" : "todo", completedAt: name === "doneAlreadyArchived" ? old : null, createdAt: old, updatedAt: old })));
    await ctx.db.insert(issueInboxArchives).values(names.map(name => ({ companyId, issueId: ids[name]!, userId, archivedAt: commentAt })));
    await ctx.db.insert(issueComments).values([...names.map(name => ({ companyId, issueId: ids[name]!, body: "Old unread", createdAt: commentAt })),
      { companyId, issueId: ids.humanReply!, authorUserId: "other-user", body: "Resurface", createdAt: newer },
      { companyId, issueId: ids.deletedReply!, authorUserId: "other-user", body: "Deleted", deletedAt: newer, createdAt: newer }]);
    await ctx.db.insert(activityLog).values(["statusChange", "doneAlreadyArchived"].map(name => ({ companyId, entityType: "issue", entityId: ids[name]!, actorType: "agent", actorId: "worker", action: "issue.updated", createdAt: newer, details: { status: name === "statusChange" ? "blocked" : "done", _previous: { status: "in_progress" } } })));
    expect((await issueService(ctx.db).unreadInboxIssueIds(companyId, userId, readable)).sort()).toEqual([ids.humanReply, ids.statusChange].sort());
  });

  it("applies read restrictions and returns fresh unread state through the badge route", async () => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Mine access");
    const [visible, denied] = [randomUUID(), randomUUID()];
    await ctx.db.insert(issues).values([{ id: visible, companyId, title: "Visible", createdByUserId: userId, createdAt: old, updatedAt: old }, { id: denied, companyId, title: "Denied", createdByUserId: userId, createdAt: old, updatedAt: newer }]);
    await ctx.db.insert(issueComments).values([visible, denied].map(issueId => ({ companyId, issueId, body: "External", createdAt: commentAt })));
    const svc = issueService(ctx.db);
    expect(await svc.unreadInboxIssueIds(companyId, userId, eq(issues.id, visible) as SQL<boolean>)).toEqual([visible]);
    expect(await svc.unreadInboxIssueIds(companyId, userId, sql<boolean>`false`)).toEqual([]);
    const app = routeApp(ctx.db, actor, sidebarBadgeRoutes), url = `/api/companies/${companyId}/sidebar-badges`;
    expect((await request(app).get(url).expect(200)).body.unreadIssueIds.sort()).toEqual([visible, denied].sort());
    await ctx.db.insert(issueReadStates).values({ companyId, issueId: visible, userId, lastReadAt: newer });
    await logActivity(ctx.db, { companyId, actorType: "user", actorId: userId, entityType: "issue", entityId: visible!, action: "issue.read_marked" });
    expect((await request(app).get(url).expect(200)).body.unreadIssueIds).toEqual([denied]);
    await request(app).get(`/api/companies/${randomUUID()}/sidebar-badges`).expect(403);
  });

  it("checks inherited task grants and private project access on each badge read", async () => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Mine privacy");
    const [parent, child, sibling, projectIssue] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const [project] = await ctx.db.insert(projects).values({ companyId, name: "Private project", visibility: "private" }).returning();
    await ctx.db.insert(issues).values({ id: parent!, companyId, title: "Private parent", visibility: "private", createdByUserId: "other-user", createdAt: old, updatedAt: old });
    await ctx.db.insert(issues).values([
      { id: child!, companyId, title: "Child", privacyParentIssueId: parent!, createdByUserId: "other-user", createdAt: old, updatedAt: old },
      { id: sibling!, companyId, title: "Sibling", privacyParentIssueId: parent!, createdByUserId: "other-user", createdAt: old, updatedAt: old },
      { id: projectIssue!, companyId, title: "Project task", projectId: project!.id, createdByUserId: "other-user", createdAt: old, updatedAt: old },
    ]);
    await ctx.db.insert(issueComments).values([parent!, child!, sibling!, projectIssue!].flatMap(issueId => [
      { companyId, issueId, authorUserId: userId, body: "Direct reply", createdAt: old },
      { companyId, issueId, authorUserId: "other-user", body: "External result", createdAt: commentAt },
    ]));
    const readCondition = await issueReadSqlCondition(ctx.db, { ...actor, source: "session" });
    const svc = issueService(ctx.db);
    expect(await svc.unreadInboxIssueIds(companyId, userId, readCondition)).toEqual([]);
    const [grant] = await ctx.db.insert(issueAccessGrants).values({ issueId: child!, subjectType: "user", subjectId: userId, source: "explicit" }).returning();
    expect(await svc.unreadInboxIssueIds(companyId, userId, readCondition)).toEqual([child]);
    await ctx.db.update(issueAccessGrants).set({ revokedAt: newer }).where(eq(issueAccessGrants.id, grant!.id));
    expect(await svc.unreadInboxIssueIds(companyId, userId, readCondition)).toEqual([]);
    await ctx.db.insert(projectAccessMembers).values({ companyId, projectId: project!.id, subjectType: "user", subjectId: userId });
    expect(await svc.unreadInboxIssueIds(companyId, userId, readCondition)).toEqual([projectIssue]);
  });

  it("drops done and cancelled issues from unread and Mine unless a human action is still open", async () => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Mine terminal");
    const names = ["open", "done", "cancelled", "doneWithApproval", "doneWithQuestion", "doneWithResolvedApproval"] as const;
    const ids = Object.fromEntries(names.map(name => [name, randomUUID()])) as Record<(typeof names)[number], string>;
    const status = (name: string) => name === "open" ? "todo" : name === "cancelled" ? "cancelled" : "done";
    await ctx.db.insert(issues).values(names.map(name => ({ id: ids[name], companyId, title: name, status: status(name), createdByUserId: userId, completedAt: status(name) === "done" ? old : null, createdAt: old, updatedAt: old })));
    await ctx.db.insert(issueComments).values(names.map(name => ({ companyId, issueId: ids[name], body: "Agent result", createdAt: commentAt })));
    const [pending, resolved] = await ctx.db.insert(approvals).values([
      { companyId, type: "request_board_approval", payload: {}, status: "pending" },
      { companyId, type: "request_board_approval", payload: {}, status: "approved" },
    ]).returning();
    await ctx.db.insert(issueApprovals).values([
      { companyId, issueId: ids.doneWithApproval, approvalId: pending!.id },
      { companyId, issueId: ids.doneWithResolvedApproval, approvalId: resolved!.id },
    ]);
    await ctx.db.insert(issueThreadInteractions).values({ companyId, issueId: ids.doneWithQuestion, kind: "request_confirmation", status: "pending", addresseeUserId: userId,
      effectiveResolverPolicy: "human_only", effectiveResolverPolicySource: "requested", payload: { version: 1 as const, prompt: "Accept?" }, createdAt: old });
    const svc = issueService(ctx.db);
    const expected = [ids.open, ids.doneWithApproval, ids.doneWithQuestion].sort();
    expect((await svc.unreadInboxIssueIds(companyId, userId, readable)).sort()).toEqual(expected);
    expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(3);
    // Mine lists the same set, and each row's isUnreadForMe agrees with the badge.
    const mine = await svc.list(companyId, { touchedByUserId: userId, inboxArchivedByUserId: userId, status: INBOX_MINE_ISSUE_STATUS_FILTER }) as Array<{ id: string; isUnreadForMe?: boolean }>;
    expect(mine.map(row => row.id).sort()).toEqual(expected);
    expect(mine.every(row => row.isUnreadForMe)).toBe(true);
    const unreadFilter = await svc.list(companyId, { unreadForUserId: userId });
    expect(unreadFilter.map(row => row.id).sort()).toEqual(expected);
    // Query-time: reopening brings the existing unread comment straight back.
    await ctx.db.update(issues).set({ status: "todo", completedAt: null }).where(eq(issues.id, ids.done));
    expect((await svc.unreadInboxIssueIds(companyId, userId, readable)).sort()).toEqual([...expected, ids.done].sort());
    const app = routeApp(ctx.db, actor, sidebarBadgeRoutes);
    const badges = (await request(app).get(`/api/companies/${companyId}/sidebar-badges`).expect(200)).body;
    expect(badges.unreadIssueIds.sort()).toEqual([...expected, ids.done].sort());
  });

  it("counts an issue awaiting this user's approval once in the sidebar inbox", async () => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Mine approvals");
    const [agent] = await ctx.db.insert(agents).values({ companyId, name: "Builder", role: "engineer", status: "idle", adapterType: "codex_local" }).returning();
    const [approvalIssue, plainIssue] = [randomUUID(), randomUUID()];
    const stageId = randomUUID();
    await ctx.db.insert(issues).values([
      { id: approvalIssue, companyId, title: "Awaiting approval", status: "in_review", createdByUserId: userId, assigneeUserId: userId, createdAt: old, updatedAt: old,
        executionState: { status: "pending", currentStageId: stageId, currentStageIndex: 0, currentStageType: "approval",
          currentParticipant: { type: "user", agentId: null, userId }, returnAssignee: { type: "agent", agentId: agent!.id, userId: null },
          reviewRequest: null, completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null, completionRequested: true, cycleDecisionIds: [] } },
      { id: plainIssue, companyId, title: "Plain unread", status: "todo", createdByUserId: userId, createdAt: old, updatedAt: old },
    ]);
    await ctx.db.insert(issueComments).values([approvalIssue, plainIssue].map(issueId => ({ companyId, issueId, authorAgentId: agent!.id, body: "Ready", createdAt: commentAt })));
    // The service still reports both: the approval issue is unread on its own.
    expect((await issueService(ctx.db).unreadInboxIssueIds(companyId, userId, readable)).sort()).toEqual([approvalIssue, plainIssue].sort());
    const app = routeApp(ctx.db, actor, sidebarBadgeRoutes);
    const badges = (await request(app).get(`/api/companies/${companyId}/sidebar-badges`).expect(200)).body;
    expect(badges.approvals).toBe(1);
    expect(badges.unreadIssueIds).toEqual([plainIssue]);
    expect(badges.inbox).toBe(badges.approvals + badges.failedRuns + badges.joinRequests + 1);
  });

});

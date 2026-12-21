import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { inboxDismissals, joinRequests } from "@paperclipai/db";
import { createSidebarBadgeReader } from "../services/sidebar-badge-cache.js";
import {
  countUndismissedSidebarJoinRequests,
  sidebarBadgeService,
} from "../services/sidebar-badges.js";
import { accessService } from "../services/access.js";
import { collapseDuplicatePendingHumanJoinRequests } from "../lib/join-request-dedupe.js";
import { assertCompanyAccess } from "./authz.js";
import { issueService } from "../services/issues.js";
import { approvalReadSqlCondition, issueReadSqlCondition } from "../services/authorization.js";

function buildDismissedAtByKey(
  dismissals: Array<{ itemKey: string; kind: string; dismissedAt: Date | string; snoozedUntil: Date | string | null }>,
): Map<string, number> {
  const now = Date.now();
  const entries: Array<[string, number]> = [];
  for (const dismissal of dismissals) {
    if (dismissal.kind === "snooze") {
      const snoozedUntil = dismissal.snoozedUntil ? new Date(dismissal.snoozedUntil).getTime() : 0;
      if (Number.isFinite(snoozedUntil) && snoozedUntil > now) entries.push([dismissal.itemKey, Number.MAX_SAFE_INTEGER]);
      continue;
    }
    entries.push([dismissal.itemKey, new Date(dismissal.dismissedAt).getTime()]);
  }
  return new Map(entries);
}

const EMPTY_SIDEBAR_BADGES_RESPONSE = {
  inbox: 0,
  approvals: 0,
  failedRuns: 0,
  joinRequests: 0,
  unreadIssueIds: [] as string[],
};

export function sidebarBadgeRoutes(db: Db) {
  const router = Router();
  const svc = sidebarBadgeService(db);
  const access = accessService(db);
  const issues = issueService(db);

  const readBadges = createSidebarBadgeReader();

  function canActorApproveJoins(req: Request, companyId: string): Promise<boolean> {
    if (req.actor.type === "board") {
      if (req.actor.source === "local_implicit" || Boolean(req.actor.isInstanceAdmin)) {
        return Promise.resolve(true);
      }
      return access.canUser(companyId, req.actor.userId, "joins:approve");
    }
    if (req.actor.type === "agent" && req.actor.agentId) {
      return access.hasPermission(companyId, "agent", req.actor.agentId, "joins:approve");
    }
    return Promise.resolve(false);
  }

  async function loadVisibleJoinRequests(companyId: string) {
    const rows = await db
      .select({
        id: joinRequests.id,
        requestType: joinRequests.requestType,
        status: joinRequests.status,
        requestingUserId: joinRequests.requestingUserId,
        requestEmailSnapshot: joinRequests.requestEmailSnapshot,
        updatedAt: joinRequests.updatedAt,
        createdAt: joinRequests.createdAt,
      })
      .from(joinRequests)
      .where(and(eq(joinRequests.companyId, companyId), eq(joinRequests.status, "pending_approval")));
    return collapseDuplicatePendingHumanJoinRequests(rows).map(({ id, updatedAt, createdAt }) => ({
      id,
      updatedAt,
      createdAt,
    }));
  }

  async function loadDismissedAtByKey(companyId: string, userId: string, itemKeys?: string[]) {
    const predicates = [
      eq(inboxDismissals.companyId, companyId),
      eq(inboxDismissals.userId, userId),
    ];
    if (itemKeys && itemKeys.length > 0) {
      predicates.push(inArray(inboxDismissals.itemKey, itemKeys));
    }
    const rows = await db
      .select({
        itemKey: inboxDismissals.itemKey,
        kind: inboxDismissals.kind,
        dismissedAt: inboxDismissals.dismissedAt,
        snoozedUntil: inboxDismissals.snoozedUntil,
      })
      .from(inboxDismissals)
      .where(and(...predicates));
    return buildDismissedAtByKey(rows);
  }

  async function loadVisibleJoinRequestsWithDismissals(companyId: string, userId: string | null) {
    if (!userId) {
      const visibleJoinRequests = await loadVisibleJoinRequests(companyId);
      return { visibleJoinRequests, dismissedAtByKey: new Map<string, number>() };
    }
    const rows = await db
      .select({
        id: joinRequests.id,
        requestType: joinRequests.requestType,
        status: joinRequests.status,
        requestingUserId: joinRequests.requestingUserId,
        requestEmailSnapshot: joinRequests.requestEmailSnapshot,
        updatedAt: joinRequests.updatedAt,
        createdAt: joinRequests.createdAt,
        dismissalItemKey: inboxDismissals.itemKey,
        dismissalKind: inboxDismissals.kind,
        dismissedAt: inboxDismissals.dismissedAt,
        snoozedUntil: inboxDismissals.snoozedUntil,
      })
      .from(joinRequests)
      .leftJoin(
        inboxDismissals,
        and(
          eq(inboxDismissals.companyId, joinRequests.companyId),
          eq(inboxDismissals.userId, userId),
          eq(inboxDismissals.itemKey, sql`'join:' || ${joinRequests.id}::text`),
        ),
      )
      .where(and(eq(joinRequests.companyId, companyId), eq(joinRequests.status, "pending_approval")));

    const deduped = collapseDuplicatePendingHumanJoinRequests(rows);
    const visibleJoinRequests = deduped.map(({ id, updatedAt, createdAt }) => ({
      id,
      updatedAt,
      createdAt,
    }));
    const dismissals = deduped.flatMap((row) =>
      row.dismissalItemKey && row.dismissalKind && row.dismissedAt
        ? [{
            itemKey: row.dismissalItemKey,
            kind: row.dismissalKind,
            dismissedAt: row.dismissedAt,
            snoozedUntil: row.snoozedUntil,
          }]
        : [],
    );
    return {
      visibleJoinRequests,
      dismissedAtByKey: buildDismissedAtByKey(dismissals),
    };
  }

  router.get("/companies/:companyId/sidebar-badges", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    const rawScope = req.query.scope;
    const scope = rawScope === undefined ? "all" : rawScope;
    if (scope !== "all" && scope !== "joins") {
      res.status(400).json({ error: "Invalid sidebar-badges scope" });
      return;
    }

    if (scope === "joins") {
      if (req.actor.type !== "board" && !(req.actor.type === "agent" && req.actor.agentId)) {
        res.json(EMPTY_SIDEBAR_BADGES_RESPONSE);
        return;
      }

      const boardUserId = req.actor.type === "board" ? req.actor.userId ?? null : null;
      const [canApproveJoins, joinData] = await Promise.all([
        canActorApproveJoins(req, companyId),
        loadVisibleJoinRequestsWithDismissals(companyId, boardUserId),
      ]);
      if (!canApproveJoins || joinData.visibleJoinRequests.length === 0) {
        res.json(EMPTY_SIDEBAR_BADGES_RESPONSE);
        return;
      }

      const joinRequestsCount = countUndismissedSidebarJoinRequests(
        joinData.visibleJoinRequests,
        joinData.dismissedAtByKey,
      );
      res.json({
        inbox: joinRequestsCount,
        approvals: 0,
        failedRuns: 0,
        joinRequests: joinRequestsCount,
        unreadIssueIds: [],
      });
      return;
    }

    const actor = req.actor;
    const durations = { access: 0, joins: 0, dismissals: 0, unread: 0, approvals: 0, runs: 0 };
    async function measure<T>(phase: keyof typeof durations, read: () => Promise<T>) {
      const start = performance.now();
      const value = await read();
      durations[phase] = performance.now() - start;
      return value;
    }

    const { badges, source } = await readBadges(companyId, actor, async () => {
      const [[issueReadCondition, approvalReadCondition], visibleJoinRequests, dismissedAtByKey] = await Promise.all([
        measure("access", () => Promise.all([issueReadSqlCondition(db, actor), approvalReadSqlCondition(db, actor)])),
        measure("joins", () => canActorApproveJoins(req, companyId).then((canApproveJoins) =>
          canApproveJoins ? loadVisibleJoinRequests(companyId) : [],
        )),
        measure("dismissals", () => actor.type === "board" && actor.userId
          ? loadDismissedAtByKey(companyId, actor.userId)
          : Promise.resolve(new Map<string, number>())),
      ]);
      // An agent's responsible user does not grant access to their Mine collection.
      const userId = actor.type === "board" ? actor.userId : null;
      const unreadIssueIds = userId
        ? await measure("unread", () => issues.unreadInboxIssueIds(companyId, userId, issueReadCondition))
        : [];
      return svc.get(companyId, {
        currentUserId: actor.type === "board" ? actor.userId ?? null : actor.onBehalfOfUserId ?? null,
        verifiedCompanyScopeReadId: companyId,
        dismissals: dismissedAtByKey,
        joinRequests: visibleJoinRequests,
        unreadIssueIds,
        approvalReadCondition,
        issueReadCondition,
        actor,
        recordTiming: (phase, duration) => { durations[phase] = duration; },
      });
    });

    // Only the computing request incurs query time. Express handles weak
    // ETags and If-None-Match for the deterministic JSON on every path.
    res.set("Cache-Control", "private, no-cache");
    res.append("Server-Timing", [
      `badges_cache;desc="${source}"`,
      ...Object.entries(durations).map(([phase, ms]) => `badges_${phase};dur=${ms.toFixed(1)}`),
    ].join(", "));
    res.json({ ...badges, unreadIssueIds: badges.unreadIssueIds ?? [] });
  });

  return router;
}

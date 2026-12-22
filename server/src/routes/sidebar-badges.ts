import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { inboxDismissals, joinRequests } from "@paperclipai/db";
import { createSidebarBadgeReader } from "../services/sidebar-badge-cache.js";
import { sidebarBadgeService } from "../services/sidebar-badges.js";
import { accessService } from "../services/access.js";
import { collapseDuplicatePendingHumanJoinRequests } from "../lib/join-request-dedupe.js";
import { assertCompanyAccess } from "./authz.js";
import { issueService } from "../services/issues.js";
import { approvalReadSqlCondition, issueReadSqlCondition } from "../services/authorization.js";

export function buildDismissedAtByKey(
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

export function sidebarBadgeRoutes(db: Db) {
  const router = Router();
  const svc = sidebarBadgeService(db);
  const access = accessService(db);
  const issues = issueService(db);

  const readBadges = createSidebarBadgeReader();

  async function visibleJoins(companyId: string, actor: Express.Request["actor"]) {
    let canApproveJoins = false;
    if (actor.type === "board") {
      canApproveJoins =
        actor.source === "local_implicit" ||
        Boolean(actor.isInstanceAdmin) ||
        (await access.canUser(companyId, actor.userId, "joins:approve"));
    } else if (actor.type === "agent" && actor.agentId) {
      canApproveJoins = await access.hasPermission(companyId, "agent", actor.agentId, "joins:approve");
    }

    return canApproveJoins
      ? collapseDuplicatePendingHumanJoinRequests(
        await db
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
          .where(and(eq(joinRequests.companyId, companyId), eq(joinRequests.status, "pending_approval")))
      ).map(({ id, updatedAt, createdAt }) => ({
        id,
        updatedAt,
        createdAt,
      }))
      : [];
  }

  function dismissals(companyId: string, actor: Express.Request["actor"]) {
    return actor.type === "board" && actor.userId
      ? db
        .select({
          itemKey: inboxDismissals.itemKey,
          kind: inboxDismissals.kind,
          dismissedAt: inboxDismissals.dismissedAt,
          snoozedUntil: inboxDismissals.snoozedUntil,
        })
        .from(inboxDismissals)
        .where(and(eq(inboxDismissals.companyId, companyId), eq(inboxDismissals.userId, actor.userId)))
        .then(buildDismissedAtByKey)
      : Promise.resolve(new Map<string, number>());
  }

  router.get("/companies/:companyId/sidebar-badges", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = req.actor;
    const durations = { access: 0, joins: 0, dismissals: 0, unread: 0, approvals: 0, runs: 0 };
    async function measure<T>(phase: keyof typeof durations, read: () => Promise<T>) {
      const start = performance.now();
      const value = await read();
      durations[phase] = performance.now() - start;
      return value;
    }

    const { badges, source } = await readBadges(companyId, actor, async () => {
      const [[issueReadCondition, approvalReadCondition], joinRequests, dismissedAtByKey] = await Promise.all([
        measure("access", () => Promise.all([issueReadSqlCondition(db, actor), approvalReadSqlCondition(db, actor)])),
        measure("joins", () => visibleJoins(companyId, actor)),
        measure("dismissals", () => dismissals(companyId, actor)),
      ]);
      // An agent's responsible user does not grant access to their Mine collection.
      const userId = actor.type === "board" ? actor.userId : null;
      const unreadIssueIds = userId
        ? await measure("unread", () => issues.unreadInboxIssueIds(companyId, userId, issueReadCondition))
        : [];
      return svc.get(companyId, {
        currentUserId: actor.type === "board" ? actor.userId ?? null : actor.onBehalfOfUserId ?? null,
        dismissals: dismissedAtByKey,
        joinRequests,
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

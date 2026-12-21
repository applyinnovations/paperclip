import { Router, type Request } from "express";
import { agents, companyMemberships, principalPermissionGrants, type Db } from "@paperclipai/db";
import { updateAgentPermissionGrantSchema, isUuidLike } from "@paperclipai/shared";
import { and, eq } from "drizzle-orm";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { accessService } from "./access.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { authorizationDeniedDetails } from "./authorization.js";
import { assignmentGrantsRemovedActivity, summarizeAssignmentGrants } from "../lib/assignment-grant-audit.js";
import { assertAuthenticated, assertCompanyAccess, hasCompanyAccess } from "../routes/authz.js";

// Fork seam (APP-2738 patch record): `PATCH /agents/:id/permission-grants`
// through the audited grant path. `app.ts` mounts this router just before
// upstream's `agentPermissionGrantRoutes`, so it answers the route and
// upstream's handler is not reached. Drop this file and its two lines in
// `app.ts` once upstream's route takes the grant lock, keeps scopes and
// matches PUT's authority.
export function auditedAgentPermissionGrantRoutes(db: Db) {
  const router = Router();
  const access = accessService(db);

  // The same authority as `PUT /agents/:id/grants`: only the board, with
  // company access, hiring authority (`agents:create`) and permission
  // management (`users:manage_permissions`).
  async function assertCanManageAgentGrants(req: Request, companyId: string) {
    assertCompanyAccess(req, companyId);
    for (const action of ["agents:create", "users:manage_permissions"] as const) {
      const decision = await access.decide({ actor: req.actor, action, resource: { type: "company", companyId } });
      if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    }
  }

  router.patch("/agents/:id/permission-grants", validate(updateAgentPermissionGrantSchema), async (req, res) => {
    assertAuthenticated(req);
    if (req.actor.type !== "board") throw forbidden("Only the board can manage an agent's grants");
    const id = req.params.id as string;
    if (!isUuidLike(id)) throw badRequest("Agent ID must be a UUID");
    const { permissionKey, enabled } = req.body;
    const found = await db.select({ companyId: agents.companyId }).from(agents)
      .where(eq(agents.id, id)).then(rows => rows[0]);
    if (!found || !hasCompanyAccess(req, found.companyId)) throw notFound("Agent not found");
    await assertCanManageAgentGrants(req, found.companyId);

    const activityActor = {
      companyId: found.companyId,
      actorType: "user" as const,
      actorId: req.actor.userId ?? "board",
    };
    // The write, its before/after snapshots and the audit entries share one
    // transaction under the agent's grant lock (the PUT route's path), so an
    // overlapping PATCH or PUT runs after this one and each entry records
    // only its own change.
    const publications: ActivityPublication[] = [];
    const result = await access.changePrincipalGrantsAudited(
      found.companyId,
      "agent",
      id,
      async (writers, tx) => {
        const agent = await tx.select({ id: agents.id, companyId: agents.companyId, status: agents.status })
          .from(agents).where(eq(agents.id, id)).for("update").then(rows => rows[0]);
        if (!agent || agent.companyId !== found.companyId) throw notFound("Agent not found");
        if (!enabled) {
          await writers.setPrincipalPermission(agent.companyId, "agent", agent.id, permissionKey, false, null);
          return { agent, scopeKept: false };
        }
        if (agent.status === "pending_approval" || agent.status === "terminated") {
          throw conflict("Cannot grant permissions to an unapproved or terminated agent");
        }
        const membership = await tx.select({ status: companyMemberships.status }).from(companyMemberships).where(and(
          eq(companyMemberships.companyId, agent.companyId),
          eq(companyMemberships.principalType, "agent"),
          eq(companyMemberships.principalId, agent.id),
        )).for("update").then(rows => rows[0]);
        if (!membership || membership.status !== "active") {
          throw conflict("Agent company membership is not active");
        }
        const existing = await tx.select({ scope: principalPermissionGrants.scope }).from(principalPermissionGrants).where(and(
          eq(principalPermissionGrants.companyId, agent.companyId),
          eq(principalPermissionGrants.principalType, "agent"),
          eq(principalPermissionGrants.principalId, agent.id),
          eq(principalPermissionGrants.permissionKey, permissionKey),
        )).then(rows => rows[0]);
        // Enabling a key the agent already holds leaves the grant as it is.
        // This route carries no scope, so rewriting the row would drop an
        // existing scope and widen the grant to the whole company.
        if (existing) return { agent, scopeKept: existing.scope !== null };
        // Insert directly: the membership is already checked active, and
        // `setPrincipalPermission` would also rewrite its role.
        await tx.insert(principalPermissionGrants).values({
          companyId: agent.companyId, principalType: "agent", principalId: agent.id,
          permissionKey, scope: null, grantedByUserId: req.actor.userId ?? null,
        });
        return { agent, scopeKept: false };
      },
      async ({ tx, result: { agent, scopeKept }, before, after }) => {
        const txDb = tx as unknown as Db;
        const grantsBefore = summarizeAssignmentGrants(before);
        const grantsAfter = summarizeAssignmentGrants(after);
        await logActivity(txDb, {
          ...activityActor,
          action: "agent.permission_grant_updated",
          entityType: "agent",
          entityId: agent.id,
          details: {
            permissionKey,
            enabled,
            ...(scopeKept ? { scopeKept } : {}),
            before: grantsBefore,
            after: grantsAfter,
          },
        }, publications);
        const grantsRemoved = assignmentGrantsRemovedActivity({
          actor: activityActor,
          agent,
          before: grantsBefore,
          after: grantsAfter,
          sourceAction: "agent.permission_grant_updated",
        });
        if (grantsRemoved) await logActivity(txDb, grantsRemoved, publications);
      },
    );
    for (const publication of publications) publishActivity(publication);
    res.json({
      agentId: result.agent.id, companyId: result.agent.companyId, permissionKey, enabled,
      ...(result.scopeKept ? { scopeKept: true } : {}),
    });
  });

  return router;
}

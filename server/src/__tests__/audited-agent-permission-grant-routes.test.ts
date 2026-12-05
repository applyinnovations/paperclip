import { randomUUID } from "node:crypto";
import fs from "node:fs";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, authUsers, companies, companyMemberships, createDb,
  principalPermissionGrants, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { agentPermissionGrantRoutes } from "../routes/agent-permission-grants.js";
import { auditedAgentPermissionGrantRoutes } from "../services/audited-agent-permission-grant-routes.js";
import { agentCommentaryRoutes } from "../routes/agent-commentary.js";
import { agentRoutes } from "../routes/agents.js";
import { errorHandler } from "../middleware/error-handler.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import * as activityLogging from "../services/activity-log.js";

// The fork seam for PATCH /agents/:id/permission-grants (APP-2738), mounted
// ahead of upstream's router exactly as app.ts does.
describe("Audited board agent permission grants", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("audited-agent-permission-grants-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), userId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Permission grants", issuePrefix: `G${companyId.slice(0, 6)}` });
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.com`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(agents).values({ id: agentId, companyId, name: "Reader", adapterType: "process", status: "idle" });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" },
      { companyId, principalType: "agent", principalId: agentId, membershipRole: "member", status: "active" },
    ]);
    await db.insert(principalPermissionGrants).values([
      { companyId, principalType: "user", principalId: userId, permissionKey: "users:manage_permissions" },
      { companyId, principalType: "user", principalId: userId, permissionKey: "agents:create" },
    ]);
    return { companyId, agentId, userId };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;
  function app(actor: express.Request["actor"]) {
    const api = express();
    api.use(express.json());
    api.use((req, _res, next) => { req.actor = actor; next(); });
    api.use(auditedAgentPermissionGrantRoutes(db));
    api.use(agentPermissionGrantRoutes(db));
    api.use(agentCommentaryRoutes(db));
    api.use("/api", agentRoutes(db));
    api.use(errorHandler);
    return api;
  }
  function owner(f: Fixture) {
    return app({ type: "board", source: "session", userId: f.userId, companyIds: [f.companyId],
      memberships: [{ companyId: f.companyId, membershipRole: "owner", status: "active" }] });
  }
  const path = (f: Fixture) => `/agents/${f.agentId}/permission-grants`;
  const grant = { permissionKey: "commentary:view", enabled: true };
  const grants = (f: Fixture) => db.select().from(principalPermissionGrants).where(and(
    eq(principalPermissionGrants.companyId, f.companyId), eq(principalPermissionGrants.principalType, "agent"),
    eq(principalPermissionGrants.principalId, f.agentId),
  ));

  it("is mounted in app.ts ahead of upstream's router, so it answers the route", () => {
    const source = fs.readFileSync(new URL("../app.ts", import.meta.url), "utf8");
    const seam = source.indexOf("api.use(auditedAgentPermissionGrantRoutes(db));");
    const upstream = source.indexOf("api.use(agentPermissionGrantRoutes(db));");
    expect(seam).toBeGreaterThan(-1);
    expect(upstream).toBeGreaterThan(seam);
  });

  it("grants and revokes commentary reads while preserving other grants and recording the operator", async () => {
    const f = await seed();
    await db.insert(principalPermissionGrants).values({ companyId: f.companyId, principalType: "agent",
      principalId: f.agentId, permissionKey: "tasks:assign", scope: { keep: true } });
    const reader = app({ type: "agent", source: "agent_key", companyId: f.companyId, agentId: f.agentId });
    const commentary = `/companies/${f.companyId}/agent-commentary`;
    expect((await request(reader).get(commentary)).status).toBe(403);
    const response = await request(owner(f)).patch(path(f)).send(grant);
    expect(response.status, response.text).toBe(200);
    expect(response.body).toEqual({ agentId: f.agentId, companyId: f.companyId, ...grant });
    expect((await request(reader).get(commentary)).status).toBe(200);
    expect(await grants(f)).toEqual(expect.arrayContaining([
      expect.objectContaining({ permissionKey: "tasks:assign", scope: { keep: true } }),
      expect.objectContaining({ permissionKey: "commentary:view", scope: null, grantedByUserId: f.userId }),
    ]));
    expect((await request(owner(f)).patch(path(f)).send({ ...grant, enabled: false })).status).toBe(200);
    expect((await request(reader).get(commentary)).status).toBe(403);
    expect(await grants(f)).toEqual([expect.objectContaining({ permissionKey: "tasks:assign", scope: { keep: true } })]);
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.entityId, f.agentId),
      eq(activityLog.action, "agent.permission_grant_updated")));
    expect(audit).toHaveLength(2);
    expect(audit.map(row => row.details)).toEqual(expect.arrayContaining([
      expect.objectContaining({ ...grant, before: expect.objectContaining({ permissionKeys: ["tasks:assign"] }),
        after: expect.objectContaining({ permissionKeys: ["commentary:view", "tasks:assign"] }) }),
      expect.objectContaining({ ...grant, enabled: false,
        before: expect.objectContaining({ permissionKeys: ["commentary:view", "tasks:assign"] }),
        after: expect.objectContaining({ permissionKeys: ["tasks:assign"] }) }),
    ]));
    expect(audit.every(row => row.actorId === f.userId && row.companyId === f.companyId)).toBe(true);
  });

  it("denies agent self-grants, foreign-company owners, and users without permission-management authority", async () => {
    const f = await seed(), foreign = await seed();
    const self = app({ type: "agent", source: "agent_key", companyId: f.companyId, agentId: f.agentId });
    expect((await request(self).patch(path(f)).send(grant)).status).toBe(403);
    expect((await request(app({ type: "none", source: "none" })).patch(path(f)).send(grant)).status).toBe(401);
    expect((await request(owner(foreign)).patch(path(f)).send(grant)).status).toBe(404);
    await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(and(
      eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, f.userId)));
    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.principalId, f.userId));
    expect((await request(owner(f)).patch(path(f)).send(grant)).status).toBe(403);
    expect(await grants(f)).toEqual([]);
  });

  it("requires the same authority as PUT: hiring authority as well as permission management", async () => {
    const f = await seed();
    await db.update(companyMemberships).set({ membershipRole: "operator" }).where(and(
      eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, f.userId)));
    await db.delete(principalPermissionGrants).where(and(eq(principalPermissionGrants.principalId, f.userId),
      eq(principalPermissionGrants.permissionKey, "agents:create")));
    const operator = app({ type: "board", source: "session", userId: f.userId, companyIds: [f.companyId],
      memberships: [{ companyId: f.companyId, membershipRole: "operator", status: "active" }] });
    expect((await request(operator).patch(path(f)).send(grant)).status).toBe(403);
    expect((await request(operator).put(`/api/agents/${f.agentId}/grants`).send({ grants: [grant] })).status).toBe(403);
    expect(await grants(f)).toEqual([]);
  });

  it("keeps an existing scope when enabling a key the agent already holds", async () => {
    const f = await seed();
    const scope = { projectIds: [randomUUID()] };
    await db.insert(principalPermissionGrants).values({ companyId: f.companyId, principalType: "agent",
      principalId: f.agentId, permissionKey: "tasks:assign", scope, grantedByUserId: null });
    const response = await request(owner(f)).patch(path(f)).send({ permissionKey: "tasks:assign", enabled: true });
    expect(response.status, response.text).toBe(200);
    expect(response.body).toEqual({ agentId: f.agentId, companyId: f.companyId, permissionKey: "tasks:assign",
      enabled: true, scopeKept: true });
    expect(await grants(f)).toEqual([
      expect.objectContaining({ permissionKey: "tasks:assign", scope, grantedByUserId: null }),
    ]);
    const [entry] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, f.agentId),
      eq(activityLog.action, "agent.permission_grant_updated")));
    expect(entry?.details).toEqual(expect.objectContaining({ scopeKept: true,
      before: expect.objectContaining({ assignScope: { "tasks:assign": expect.objectContaining(scope) } }),
      after: expect.objectContaining({ assignScope: { "tasks:assign": expect.objectContaining(scope) } }) }));
  });

  it("records the assignment-grant removal when an active agent loses its last assignment grant", async () => {
    const f = await seed();
    await db.insert(principalPermissionGrants).values([
      { companyId: f.companyId, principalType: "agent", principalId: f.agentId, permissionKey: "tasks:assign" },
      { companyId: f.companyId, principalType: "agent", principalId: f.agentId, permissionKey: "tasks:assign_scope",
        scope: { projectIds: [randomUUID()] } },
    ]);
    const removals = () => db.select().from(activityLog).where(and(eq(activityLog.entityId, f.agentId),
      eq(activityLog.action, "agent.assignment_grants_removed")));
    expect((await request(owner(f)).patch(path(f)).send({ permissionKey: "tasks:assign", enabled: false })).status).toBe(200);
    expect(await removals()).toEqual([]);
    expect((await request(owner(f)).patch(path(f)).send({ permissionKey: "tasks:assign_scope", enabled: false })).status)
      .toBe(200);
    const [removal, ...rest] = await removals();
    expect(rest).toEqual([]);
    expect(removal).toEqual(expect.objectContaining({ actorType: "user", actorId: f.userId, companyId: f.companyId }));
    expect(removal?.details).toEqual(expect.objectContaining({ sourceAction: "agent.permission_grant_updated",
      before: expect.objectContaining({ permissionKeys: ["tasks:assign_scope"] }),
      after: expect.objectContaining({ permissionKeys: [], assignScope: null }) }));
  });

  it("serializes an overlapping PATCH and PUT on the agent's grant lock, each auditing its own change", async () => {
    const f = await seed(), api = owner(f);
    await db.insert(principalPermissionGrants).values({ companyId: f.companyId, principalType: "agent",
      principalId: f.agentId, permissionKey: "tasks:assign" });
    const key = `paperclip:principal-grants:${f.companyId}:agent:${f.agentId}`;
    let release!: () => void, locked!: () => void;
    const released = new Promise<void>(done => { release = done; });
    const lockTaken = new Promise<void>(done => { locked = done; });
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
      locked();
      await released;
    });
    await lockTaken;
    const waiters = async () => (await db.execute(sql`select 1 from pg_locks
      where locktype = 'advisory' and not granted`) as unknown as unknown[]).length;
    const patch = request(api).patch(path(f)).send(grant).then(r => r);
    const put = request(api).put(`/api/agents/${f.agentId}/grants`).send({ grants: [{ permissionKey: "tasks:assign" }] })
      .then(r => r);
    for (let attempt = 0; attempt < 200 && await waiters() < 2; attempt++) await new Promise(done => setTimeout(done, 25));
    expect(await waiters()).toBe(2);
    release();
    await holder;
    const [patched, replaced] = await Promise.all([patch, put]);
    expect(patched.status, patched.text).toBe(200);
    expect(replaced.status, replaced.text).toBe(200);
    const entries = await db.select().from(activityLog).where(and(eq(activityLog.entityId, f.agentId),
      sql`${activityLog.action} in ('agent.permission_grant_updated', 'agent.grants_updated')`));
    expect(entries).toHaveLength(2);
    type Snapshot = { permissionKeys: string[] };
    const details = entries.map(row => row.details as { before: Snapshot; after: Snapshot });
    // Either may win the lock. Whichever ran first started from the seeded
    // grant; the other started from exactly what the first left behind, and
    // the agent ends with what the later writer recorded.
    const first = details.find(entry => entry.before.permissionKeys.join() === "tasks:assign"
      && details.some(other => other !== entry && JSON.stringify(other.before) === JSON.stringify(entry.after)));
    const second = details.find(entry => entry !== first);
    expect(first).toBeDefined();
    expect(second!.before).toEqual(first!.after);
    expect((await grants(f)).map(row => row.permissionKey).sort()).toEqual(second!.after.permissionKeys);
  });

  it("rejects invalid grants and inactive agents or memberships without reactivating them", async () => {
    const f = await seed(), api = owner(f);
    expect((await request(api).patch(path(f)).send({ ...grant, permissionKey: "invalid" })).status).toBe(400);
    expect((await request(api).patch(path(f)).send({ ...grant, scope: { companyId: "foreign" } })).status).toBe(400);
    await db.update(agents).set({ status: "pending_approval" }).where(eq(agents.id, f.agentId));
    expect((await request(api).patch(path(f)).send(grant)).status).toBe(409);
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agentId));
    await db.update(companyMemberships).set({ status: "suspended" }).where(and(
      eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, f.agentId)));
    expect((await request(api).patch(path(f)).send(grant)).status).toBe(409);
    expect(await grants(f)).toEqual([]);
    await db.delete(companyMemberships).where(and(
      eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, f.agentId)));
    expect((await request(api).patch(path(f)).send(grant)).status).toBe(409);
  });

  it("serializes concurrent additions of the same grant", async () => {
    const f = await seed(), api = owner(f);
    const responses = await Promise.all([request(api).patch(path(f)).send(grant), request(api).patch(path(f)).send(grant)]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(await grants(f)).toHaveLength(1);
  });

  it("rolls back the grant if its audit record cannot be saved", async () => {
    const f = await seed();
    const failure = vi.spyOn(activityLogging, "logActivity").mockRejectedValueOnce(new Error("Audit storage unavailable"));
    try {
      expect((await request(owner(f)).patch(path(f)).send(grant)).status).toBe(500);
      expect(await grants(f)).toEqual([]);
    } finally { failure.mockRestore(); }
  });
});

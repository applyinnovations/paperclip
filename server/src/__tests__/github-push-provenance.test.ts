import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, externalObjects, heartbeatRuns, issues } from "@paperclipai/db";
import { createHostClientHandlers } from "../../../packages/plugins/sdk/src/host-client-factory.js";
import { runtimeConnectionIntentRoutes } from "../routes/connection-intents.js";
import { createRuntimeToolsToken } from "../runtime-tools-token.js";
import { errorHandler } from "../middleware/index.js";
import { createGitHubAppWebhookVerifier } from "../services/github-app-webhooks.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import {
  PUSH_PROVENANCE_ATTEMPT_TYPE,
  PUSH_PROVENANCE_PROVIDER_KEY,
  PUSH_PROVENANCE_REF_UPDATE_TYPE,
  canonicalGitHubRepository,
  canonicalGitRef,
  listBranchUpdates,
} from "../services/github-push-provenance.js";
import {
  GITHUB_DELIVERY_RETENTION_MS,
  createGitHubWebhookRedelivery,
  setGitHubWebhookRecoveryScheduler,
} from "../services/github-webhook-redelivery.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const SECRET = "push-webhook-secret";
const CONFIG_PATH = "/etc/paperclip/github-apps.json";
const sha = (seed: number | string) => createHmac("sha1", "fixture").update(String(seed)).digest("hex");
const ZERO = "0".repeat(40);

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("GitHub push provenance", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyA = randomUUID(), companyB = randomUUID();
  const appIds = { [companyA]: "5462605", [companyB]: "6000001" } as Record<string, string>;
  let app: express.Express;

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "test-push-provenance-signing-secret");
    database = await startEmbeddedPostgresTestDatabase("paperclip-push-provenance-");
    db = createDb(database.connectionString);
    for (const companyId of [companyA, companyB]) {
      await db.insert(companies).values({ id: companyId, name: `Company ${companyId.slice(0, 4)}`, issuePrefix: `P${companyId.slice(0, 5)}` });
    }
    app = express();
    app.use(express.json());
    app.use(runtimeConnectionIntentRoutes(db));
    app.use(errorHandler);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    vi.unstubAllEnvs();
  }, 60_000);

  async function agent(companyId: string, name: string) {
    const id = randomUUID();
    await db.insert(agents).values({ id, companyId, name, role: "engineer", status: "running", adapterType: "codex_local" });
    return id;
  }
  async function issue(companyId: string, title: string) {
    const id = randomUUID();
    await db.insert(issues).values({ id, companyId, title, status: "in_progress" });
    return id;
  }
  async function run(companyId: string, agentId: string, issueId: string) {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({ id, companyId, agentId, scopeKind: "issue", issueId, status: "running",
      contextSnapshot: { issueId } });
    return { companyId, agentId, runId: id, issueId };
  }
  const tokenFor = (r: { companyId: string; agentId: string; runId: string }) => createRuntimeToolsToken({
    ...r, responsibleUserId: "owner", scope: "github_credentials",
  })!.token;

  /** The launcher's report, through the real runtime route. */
  function report(r: { companyId: string; agentId: string; runId: string }, body: Record<string, unknown>) {
    return request(app)
      .post("/runtime-tools/github/push-attempts")
      .set("Authorization", `Bearer ${tokenFor(r)}`)
      .send(body);
  }
  const push = (r: Parameters<typeof report>[0], ref: string, before: string, after: string, result = "ok", extra: Record<string, unknown> = {}) =>
    report(r, { repository: "Acme/Widgets", exitCode: result === "ok" ? 0 : 1, updates: [{ ref, before, after, result }], ...extra });

  const appsFile = () => JSON.stringify({ apps: [companyA, companyB].map((companyId) => ({
    companyId, appId: appIds[companyId], installationId: `${appIds[companyId]}9`,
    privateKeyFile: `/keys/${companyId}.pem`, webhookSecretFile: `/secrets/${companyId}`,
  })) });
  /** Host services as the GitHub plugin sees them, with real webhook signature verification. */
  const services = (database: typeof db = db) => buildHostServices(database, "plugin-record-id", "paperclip.github",
    { forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn() }) } as never, undefined, {
      githubAppWebhooks: createGitHubAppWebhookVerifier({
        env: { PAPERCLIP_GITHUB_APPS_FILE: CONFIG_PATH },
        readConfigFile: appsFile,
        readSecret: async () => SECRET,
      }),
    });
  const handlers = (svc = services()) => createHostClientHandlers({
    pluginId: "paperclip.github",
    capabilities: ["github.push-provenance.read", "github.push-provenance.record"] as never,
    services: svc,
  });
  const scope = (companyId: string) => ({ invocationScope: { companyId } });

  function delivery(companyId: string, payload: Record<string, unknown>, deliveryId: string = randomUUID(), event = "push") {
    const rawBody = JSON.stringify({ installation: { id: Number(`${appIds[companyId]}9`) }, ...payload });
    return {
      rawBody,
      headers: {
        "x-github-hook-installation-target-type": "integration",
        "x-github-hook-installation-target-id": appIds[companyId]!,
        "x-github-event": event,
        "x-github-delivery": deliveryId,
        "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(rawBody).digest("hex")}`,
      },
    };
  }
  const evidence = (companyId: string, ref: string, before: string, after: string, extra: Record<string, unknown> = {}, deliveryId?: string) =>
    handlers()["githubApp.recordPushEvidence"](delivery(companyId, {
      ref, before, after, forced: false, repository: { full_name: "acme/widgets" }, ...extra,
    }, deliveryId));
  async function readAll(companyId: string, ref: string, options: { afterSha?: string } = {}) {
    const call = handlers()["githubApp.listBranchUpdates"];
    const updates = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const page = await call({ repository: "acme/widgets", ref, ...options, cursor }, scope(companyId));
      updates.push(...page.updates);
      pages += 1;
      expect(page.complete).toBe(page.nextCursor === null);
      if (page.complete) return { updates, pages };
      cursor = page.nextCursor;
    }
  }

  it("attributes concurrent pushes from runs on different issues to the run that sent each update", async () => {
    const engineer = await run(companyA, await agent(companyA, "Engineer"), await issue(companyA, "Issue A"));
    const reviewer = await run(companyA, await agent(companyA, "Reviewer"), await issue(companyA, "Issue B"));
    const bystander = await run(companyA, await agent(companyA, "Bystander"), engineer.issueId);
    const ref = "refs/heads/concurrent";
    const [a, b, c] = await Promise.all([
      push(engineer, ref, sha("c0"), sha("c1")),
      push(reviewer, ref, sha("c1"), sha("c2")),
      // Same repo, another branch, at the same time on the engineer's issue.
      push(bystander, "refs/heads/elsewhere", sha("e0"), sha("e1")),
    ]);
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
    await Promise.all([evidence(companyA, ref, sha("c1"), sha("c2")), evidence(companyA, ref, sha("c0"), sha("c1"))]);

    const { updates } = await readAll(companyA, "concurrent");
    expect(updates.map((u) => [u.beforeSha, u.afterSha, u.state, u.runId, u.agentId, u.issueId])).toEqual([
      [sha("c0"), sha("c1"), "confirmed", engineer.runId, engineer.agentId, engineer.issueId],
      [sha("c1"), sha("c2"), "confirmed", reviewer.runId, reviewer.agentId, reviewer.issueId],
    ]);
    // The reviewer's head is not attributed to the engineer for overlapping in time.
    const head = await readAll(companyA, ref, { afterSha: sha("c2") });
    expect(head.updates.flatMap((u) => u.pushers.map((p) => p.agentId))).toEqual([reviewer.agentId]);
  });

  it("takes identity only from run authentication, and only while the run is active", async () => {
    const pusher = await run(companyA, await agent(companyA, "Pusher"), await issue(companyA, "Own issue"));
    const victim = await run(companyA, await agent(companyA, "Victim"), await issue(companyA, "Victim issue"));
    const ref = "refs/heads/identity";
    expect((await push(pusher, ref, sha("i0"), sha("i1"), "ok", {
      companyId: companyB, runId: victim.runId, agentId: victim.agentId, issueId: victim.issueId,
    })).status).toBe(200);
    await evidence(companyA, ref, sha("i0"), sha("i1"));
    const [update] = (await readAll(companyA, ref)).updates;
    expect(update).toMatchObject({ state: "confirmed", runId: pusher.runId, agentId: pusher.agentId, issueId: pusher.issueId });

    const browser = await request(app).post("/runtime-tools/github/push-attempts")
      .set("Authorization", `Bearer ${tokenFor(pusher)}`).set("Origin", "http://127.0.0.1").send({});
    expect(browser.status).toBe(403);
    const wrongScope = createRuntimeToolsToken({ ...pusher, responsibleUserId: "owner", scope: "connection_intents" })!.token;
    expect((await request(app).post("/runtime-tools/github/push-attempts").set("Authorization", `Bearer ${wrongScope}`)
      .send({})).status).toBe(401);
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, pusher.runId));
    expect((await push(pusher, ref, sha("i1"), sha("i2"))).status).toBe(403);
  });

  it("handles duplicate, redelivered and out-of-order evidence without a transient confirmation", async () => {
    const pusher = await run(companyA, await agent(companyA, "Late reporter"), await issue(companyA, "Order"));
    const ref = "refs/heads/out-of-order";
    const deliveryId = randomUUID();
    // GitHub's evidence first: nobody has claimed it yet, so it is unattributed (pending).
    await expect(evidence(companyA, ref, sha("o0"), sha("o1"), {}, deliveryId)).resolves.toEqual({ recorded: true, duplicate: false });
    expect((await readAll(companyA, ref)).updates).toMatchObject([{ state: "unattributed", pushers: [], runId: null }]);
    // Redelivery of the same delivery, and a second delivery of the same transition.
    await expect(evidence(companyA, ref, sha("o0"), sha("o1"), {}, deliveryId)).resolves.toEqual({ recorded: true, duplicate: true });
    await expect(evidence(companyA, ref, sha("o0"), sha("o1"))).resolves.toEqual({ recorded: true, duplicate: true });
    // The attempt lands late, then the launcher retries it.
    await push(pusher, ref, sha("o0"), sha("o1"));
    await push(pusher, ref, sha("o0"), sha("o1"));
    const { updates } = await readAll(companyA, ref);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ state: "confirmed", runId: pusher.runId, pushers: [{ runId: pusher.runId, outcome: "succeeded" }] });
    const storedUpdates = await db
      .select()
      .from(externalObjects)
      .where(and(
        eq(externalObjects.providerKey, PUSH_PROVENANCE_PROVIDER_KEY),
        eq(externalObjects.objectType, PUSH_PROVENANCE_REF_UPDATE_TYPE),
        eq(externalObjects.displayKey, `acme/widgets\t${ref}`),
      ));
    expect(storedUpdates).toHaveLength(1);
    expect(storedUpdates[0]).toMatchObject({ isTerminal: true, nextRefreshAt: null });
  });

  it("never counts failed or no-op pushes, keeps force-pushed history, and marks competing claims ambiguous", async () => {
    const first = await run(companyA, await agent(companyA, "First"), await issue(companyA, "Force A"));
    const second = await run(companyA, await agent(companyA, "Second"), await issue(companyA, "Force B"));
    const ref = "refs/heads/force";
    // Rejected by the remote: recorded as failed and never listed as an update.
    expect((await push(first, ref, sha("f0"), sha("f-rejected"), "ng")).status).toBe(200);
    expect((await readAll(companyA, ref)).updates).toEqual([]);
    expect(await db
      .select()
      .from(externalObjects)
      .where(and(
        eq(externalObjects.providerKey, PUSH_PROVENANCE_PROVIDER_KEY),
        eq(externalObjects.objectType, PUSH_PROVENANCE_ATTEMPT_TYPE),
        eq(externalObjects.remoteVersion, first.runId),
      )))
      .toMatchObject([{ statusKey: "failed", isTerminal: true, nextRefreshAt: null, data: { outcome: "failed" } }]);
    // GitHub moving the ref anyway does not credit the failed attempt.
    await evidence(companyA, ref, sha("f0"), sha("f-rejected"));
    expect((await readAll(companyA, ref)).updates).toMatchObject([{ state: "unattributed", pushers: [] }]);
    // A no-op push sends no update: there is nothing to record, and an empty or self-referencing report is refused.
    expect((await report(first, { repository: "acme/widgets", updates: [] })).status).toBe(422);
    expect((await push(first, ref, sha("f1"), sha("f1"))).status).toBe(422);
    // A real push, then a force-push by another run that rewrites it.
    await push(first, ref, sha("f-rejected"), sha("f1"));
    await evidence(companyA, ref, sha("f-rejected"), sha("f1"));
    await push(second, ref, sha("f1"), sha("f2"), "ok", { forced: true });
    await evidence(companyA, ref, sha("f1"), sha("f2"), { forced: true });
    // A run that reports the same transition again makes it ambiguous rather than attributing it.
    await push(first, ref, sha("f1"), sha("f2"), "unknown");
    const { updates } = await readAll(companyA, ref);
    expect(updates.map((u) => [u.afterSha, u.state, u.forced, u.runId])).toEqual([
      [sha("f-rejected"), "unattributed", false, null],
      [sha("f1"), "confirmed", false, first.runId],
      [sha("f2"), "ambiguous", true, null],
    ]);
    expect(updates[2]!.pushers.map((p) => [p.runId, p.outcome])).toEqual([
      [second.runId, "succeeded"], [first.runId, "unknown"],
    ]);
    // A deleted branch is an update too.
    await evidence(companyA, ref, sha("f2"), ZERO);
    expect((await readAll(companyA, ref)).updates.at(-1)).toMatchObject({ afterSha: ZERO, state: "unattributed" });
  });

  it("survives run completion and a restart, and keeps credentials out of rows and responses", async () => {
    const pusher = await run(companyA, await agent(companyA, "Durable"), await issue(companyA, "Restart"));
    const ref = "refs/heads/restart";
    await push(pusher, ref, sha("r0"), sha("r1"), "ok", { token: "ghs_secret-token", url: "https://x-access-token:ghs_secret@github.com/acme/widgets" });
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, pusher.runId));
    // A new client and new host services: nothing is held in memory.
    const restarted = createDb(database.connectionString);
    try {
      const page = await createHostClientHandlers({
        pluginId: "paperclip.github",
        capabilities: ["github.push-provenance.read"] as never,
        services: buildHostServices(restarted, "plugin-record-id", "paperclip.github",
          { forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn() }) } as never),
      })["githubApp.listBranchUpdates"]({ repository: "acme/widgets", ref }, scope(companyA));
      expect(page.updates).toMatchObject([{ state: "attempted", runId: null, pushers: [{ runId: pusher.runId }] }]);
    } finally {
      await restarted.$client.end({ timeout: 1 });
    }
    await evidence(companyA, ref, sha("r0"), sha("r1"));
    const { updates } = await readAll(companyA, ref);
    expect(updates).toMatchObject([{ state: "confirmed", runId: pusher.runId }]);
    const rows = JSON.stringify([
      await db
        .select()
        .from(externalObjects)
        .where(and(
          eq(externalObjects.providerKey, PUSH_PROVENANCE_PROVIDER_KEY),
          eq(externalObjects.objectType, PUSH_PROVENANCE_REF_UPDATE_TYPE),
          eq(externalObjects.displayKey, `acme/widgets\t${ref}`),
        )),
      await db
        .select()
        .from(externalObjects)
        .where(and(
          eq(externalObjects.providerKey, PUSH_PROVENANCE_PROVIDER_KEY),
          eq(externalObjects.objectType, PUSH_PROVENANCE_ATTEMPT_TYPE),
          eq(externalObjects.remoteVersion, pusher.runId),
        )),
      updates,
    ]);
    expect(rows).not.toMatch(/secret|x-access-token|https:/);
  });

  it("keeps every company's provenance to itself", async () => {
    const pusherA = await run(companyA, await agent(companyA, "A pusher"), await issue(companyA, "Cross A"));
    const ref = "refs/heads/cross-company";
    await push(pusherA, ref, sha("x0"), sha("x1"));
    // Company B's App reports the same transition: it does not confirm company A's attempt.
    await evidence(companyB, ref, sha("x0"), sha("x1"));
    expect((await readAll(companyB, ref)).updates).toMatchObject([{ state: "unattributed", pushers: [] }]);
    expect((await readAll(companyA, ref)).updates).toMatchObject([{ state: "attempted", pushers: [{ runId: pusherA.runId }] }]);
    // A plugin invoked for company B cannot read company A.
    const call = handlers()["githubApp.listBranchUpdates"];
    await expect(call({ repository: "acme/widgets", ref, companyId: companyA }, scope(companyB))).rejects.toThrow(/scoped to company/);
    await expect(call({ repository: "acme/widgets", ref }, {})).rejects.toThrow(/company context is required/);
    // Without the capability there is no read or record at all.
    const noCapability = createHostClientHandlers({ pluginId: "paperclip.github", capabilities: ["github.app.webhooks.verify"] as never, services: services() });
    await expect(noCapability["githubApp.listBranchUpdates"]({ repository: "acme/widgets", ref }, scope(companyA))).rejects.toThrow(/github\.push-provenance\.read/);
    await expect(noCapability["githubApp.recordPushEvidence"](delivery(companyA, {}))).rejects.toThrow(/github\.push-provenance\.record/);
    // Unsigned or forged evidence, and other events, are not recorded.
    const forged = delivery(companyA, { ref, before: sha("x1"), after: sha("x2"), repository: { full_name: "acme/widgets" } });
    await expect(handlers()["githubApp.recordPushEvidence"]({ ...forged, headers: { ...forged.headers, "x-hub-signature-256": "sha256=00" } }))
      .resolves.toEqual({ recorded: false, reason: "bad_signature" });
    await expect(handlers()["githubApp.recordPushEvidence"](delivery(companyA, { action: "opened" }, randomUUID(), "pull_request")))
      .resolves.toEqual({ recorded: false, reason: "not_push_event" });
    expect((await readAll(companyA, ref)).updates).toHaveLength(1);
  });

  it("stores and returns GitHub's verified push sender for human, bot and legacy evidence", async () => {
    const engineer = await run(companyA, await agent(companyA, "Mixed engineer"), await issue(companyA, "Mixed branch"));
    const ref = "refs/heads/mixed-sender";
    // The agent's managed push, before evidence: no sender is known yet.
    await push(engineer, ref, sha("s0"), sha("s1"));
    expect((await readAll(companyA, ref)).updates).toMatchObject([{ state: "attempted", githubSenderLogin: null, githubSenderType: null }]);
    await evidence(companyA, ref, sha("s0"), sha("s1"), { sender: { login: "paperclip-acme[bot]", type: "Bot", id: 1 } });
    // A human pushes locally with their own account; a bot pushes outside the managed hook.
    const humanDelivery = randomUUID();
    await evidence(companyA, ref, sha("s1"), sha("s2"), { sender: { login: "alex", type: "User", id: 2 } }, humanDelivery);
    await evidence(companyA, ref, sha("s2"), sha("s3"), { sender: { login: "other-app[bot]", type: "Bot" } });
    // Evidence without a usable sender stays null, as do rows recorded before senders were stored.
    await evidence(companyA, ref, sha("s3"), sha("s4"));
    await evidence(companyA, ref, sha("s4"), sha("s5"), { sender: { login: "", type: 42 } });
    await evidence(companyA, ref, sha("s5"), sha("s6"), { sender: { login: "alex", type: "User" } });
    await db.execute(sql`update external_objects set data = data - 'githubSenderLogin' - 'githubSenderType'
      where provider_key = ${PUSH_PROVENANCE_PROVIDER_KEY} and status_key = ${sha("s6")}`);
    // A later delivery of the same transition does not overwrite the first delivery's sender.
    await expect(evidence(companyA, ref, sha("s1"), sha("s2"), { sender: { login: "mallory", type: "Bot" } }))
      .resolves.toEqual({ recorded: true, duplicate: true });
    await expect(evidence(companyA, ref, sha("s1"), sha("s2"), { sender: { login: "alex", type: "User" } }, humanDelivery))
      .resolves.toEqual({ recorded: true, duplicate: true });

    const { updates } = await readAll(companyA, ref);
    expect(updates.map((u) => [u.afterSha, u.state, u.agentId, u.githubSenderLogin, u.githubSenderType])).toEqual([
      [sha("s1"), "confirmed", engineer.agentId, "paperclip-acme[bot]", "Bot"],
      [sha("s2"), "unattributed", null, "alex", "User"],
      [sha("s3"), "unattributed", null, "other-app[bot]", "Bot"],
      [sha("s4"), "unattributed", null, null, null],
      [sha("s5"), "unattributed", null, null, null],
      [sha("s6"), "unattributed", null, null, null],
    ]);
    // Exact-head reads carry the sender too, and the evidence keeps its forced flag.
    const head = await readAll(companyA, ref, { afterSha: sha("s2") });
    expect(head.updates).toMatchObject([{ state: "unattributed", forced: false, githubSenderLogin: "alex", githubSenderType: "User" }]);
  });

  it("pages through more than 100 runs on one issue and says when the read is complete", async () => {
    const issueId = await issue(companyA, "Busy issue");
    const agentId = await agent(companyA, "Busy");
    const ref = "refs/heads/busy";
    const runs = [];
    for (let index = 0; index < 150; index++) runs.push(await run(companyA, agentId, issueId));
    for (let index = 0; index < runs.length; index++) {
      expect((await push(runs[index]!, ref, sha(`b${index}`), sha(`b${index + 1}`))).status).toBe(200);
      await evidence(companyA, ref, sha(`b${index}`), sha(`b${index + 1}`));
    }
    const first = await handlers()["githubApp.listBranchUpdates"]({ repository: "acme/widgets", ref }, scope(companyA));
    expect(first.updates).toHaveLength(100);
    expect(first.complete).toBe(false);
    expect(first.nextCursor).toEqual(expect.any(String));
    const { updates, pages } = await readAll(companyA, ref);
    expect(pages).toBe(2);
    expect(updates).toHaveLength(150);
    expect(updates.every((u) => u.state === "confirmed" && u.issueId === issueId)).toBe(true);
    expect(new Set(updates.map((u) => u.runId))).toEqual(new Set(runs.map((r) => r.runId)));
    // The exact head is found without paging, and bad paging input is refused rather than capped.
    const head = await handlers()["githubApp.listBranchUpdates"]({ repository: "acme/widgets", ref, afterSha: sha("b150") }, scope(companyA));
    expect(head).toMatchObject({ complete: true, updates: [{ runId: runs[149]!.runId, state: "confirmed" }] });
    await expect(handlers()["githubApp.listBranchUpdates"]({ repository: "acme/widgets", ref, limit: 500 }, scope(companyA))).rejects.toThrow(/limit/);
    await expect(handlers()["githubApp.listBranchUpdates"]({ repository: "acme/widgets", ref, cursor: "forged" }, scope(companyA))).rejects.toThrow(/cursor/);
  }, 60_000);

  it("confirms a push whose report and push delivery both failed while Paperclip was down, once it is healthy again (APP-3026)", async () => {
    const pusher = await run(companyA, await agent(companyA, "Outage pusher"), await issue(companyA, "Outage"));
    const ref = "refs/heads/outage";
    const before = sha("d0"), after = sha("d1");
    const requestSweep = vi.fn();
    setGitHubWebhookRecoveryScheduler({ requestSweep } as never);
    try {
      // The database is down: every query fails, as `insert into "external_objects"` did on 3 Dec.
      const down = new Proxy(db, {
        get(target, key, receiver) {
          if (["select", "insert", "update", "transaction", "execute"].includes(String(key))) {
            return () => { throw new Error('Failed query: insert into "external_objects"'); };
          }
          return Reflect.get(target, key, receiver);
        },
      });
      const downApp = express();
      downApp.use(express.json());
      downApp.use(runtimeConnectionIntentRoutes(down));
      downApp.use(errorHandler);
      const body = { repository: "Acme/Widgets", exitCode: 0, updates: [{ ref, before, after, result: "ok" }] };
      // The launcher's first report gets a 500, and so does GitHub's `push` delivery.
      const failedReport = await request(downApp).post("/runtime-tools/github/push-attempts")
        .set("Authorization", `Bearer ${tokenFor(pusher)}`).send(body);
      expect(failedReport.status).toBe(500);
      expect(requestSweep).toHaveBeenCalled();
      const guid = randomUUID();
      const signed = delivery(companyA, { ref, before, after, forced: false, repository: { full_name: "acme/widgets" },
        sender: { login: "paperclip-agent[bot]", type: "Bot" } }, guid);
      await expect(handlers(services(down))["githubApp.recordPushEvidence"](signed)).rejects.toThrow(/Failed query/);
      const github = [{ id: 7001, guid, delivered_at: new Date().toISOString(), redelivery: false, status_code: 500,
        event: "push", installation_id: Number(`${appIds[companyA]}9`) }];
      expect((await readAll(companyA, ref)).updates).toEqual([]);

      // Paperclip is healthy again. The launcher's backoff retry lands; GitHub's evidence is still missing.
      expect((await request(app).post("/runtime-tools/github/push-attempts")
        .set("Authorization", `Bearer ${tokenFor(pusher)}`).send(body)).status).toBe(200);
      expect((await readAll(companyA, ref)).updates).toMatchObject([{ state: "attempted", githubEvidenceRecovery: "pending" }]);

      // The recovery sweep asks GitHub to redeliver; GitHub sends the same signed delivery to the plugin again.
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const calls: string[] = [];
      const fetchImpl = (async (url: string, init: RequestInit) => {
        const { pathname } = new URL(url);
        // Each App authenticates as itself: an App JWT whose issuer is the App ID.
        const jwt = String((init.headers as Record<string, string>).authorization).replace(/^Bearer /, "");
        const issuer = String(JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")).iss);
        calls.push(`${init.method} ${pathname}`);
        if (init.method === "GET" && pathname === "/app/hook/deliveries") {
          // Newest first, as GitHub lists them; only company A's App has deliveries.
          return new Response(JSON.stringify(issuer === appIds[companyA] ? [...github].reverse() : []), { status: 200 });
        }
        const redeliver = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(pathname);
        if (init.method === "POST" && redeliver) {
          const original = github.find((d) => d.id === Number(redeliver[1]))!;
          await handlers()["githubApp.recordPushEvidence"](signed);
          github.push({ ...original, id: original.id + 1, redelivery: true, status_code: 200, delivered_at: new Date().toISOString() });
          return new Response(null, { status: 202 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;
      let healthy = false;
      const recovery = createGitHubWebhookRedelivery({
        healthy: async () => healthy,
        env: { PAPERCLIP_GITHUB_APPS_FILE: CONFIG_PATH },
        readConfigFile: appsFile,
        readPrivateKey: async () => privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        fetchImpl,
      });
      // A sweep while the database is still down spends nothing.
      await expect(recovery.sweep()).resolves.toEqual({ status: "unhealthy" });
      expect(calls).toEqual([]);
      healthy = true;
      const swept = await recovery.sweep();
      expect(swept).toMatchObject({ status: "swept", apps: [
        { appId: appIds[companyA], redelivered: [guid], exhausted: [], error: null },
        { appId: appIds[companyB], redelivered: [], error: null },
      ] });
      expect(calls).toContain("POST /app/hook/deliveries/7001/attempts");

      const { updates } = await readAll(companyA, ref);
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({
        state: "confirmed", afterSha: after, agentId: pusher.agentId, runId: pusher.runId, issueId: pusher.issueId,
        pushers: [{ agentId: pusher.agentId, runId: pusher.runId }], githubEvidenceRecovery: null,
      });

      // Deduplicated by delivery GUID: a later sweep sees the successful redelivery and leaves it alone.
      calls.length = 0;
      await recovery.sweep();
      expect(calls.filter((call) => call.startsWith("POST"))).toEqual([]);
    } finally {
      setGitHubWebhookRecoveryScheduler(null);
    }
  }, 60_000);

  it("says when GitHub's evidence can no longer be recovered because the delivery has expired (APP-3026)", async () => {
    const pusher = await run(companyA, await agent(companyA, "Expired pusher"), await issue(companyA, "Expired"));
    const ref = "refs/heads/expired";
    expect((await push(pusher, ref, sha("x0"), sha("x1"))).status).toBe(200);
    const page = (now: Date) => listBranchUpdates(db, companyA, { repository: "acme/widgets", ref }, now);
    expect((await page(new Date())).updates).toMatchObject([{ state: "attempted", githubEvidenceRecovery: "pending" }]);
    const later = new Date(Date.now() + GITHUB_DELIVERY_RETENTION_MS + 60_000);
    expect((await page(later)).updates).toMatchObject([{ state: "attempted", githubEvidenceRecovery: "expired" }]);
  });
});

describe("push provenance names", () => {
  it.each([
    ["acme/widgets", "acme/widgets"],
    ["Acme/Widgets.git", "acme/widgets"],
    ["https://github.com/Acme/Widgets.git", "acme/widgets"],
    ["git@github.com:Acme/Widgets.git", "acme/widgets"],
    ["https://gitlab.com/acme/widgets", null],
    ["https://github.com/acme", null],
    ["acme/widgets/extra", null],
  ])("canonicalises repository %s", (input, expected) => {
    expect(canonicalGitHubRepository(input)).toBe(expected);
  });
  it.each([
    ["main", "refs/heads/main"],
    ["refs/heads/feature/x", "refs/heads/feature/x"],
    ["refs/tags/v1", "refs/tags/v1"],
    ["bad..ref", null],
    ["has space", null],
  ])("canonicalises ref %s", (input, expected) => {
    expect(canonicalGitRef(input)).toBe(expected);
  });
});

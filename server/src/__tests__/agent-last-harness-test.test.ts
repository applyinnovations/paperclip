import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agentApiKeys, agents, authUsers, companies, companyMemberships, createDb, type Db } from "@paperclipai/db";
import type { AdapterEnvironmentTestResult } from "@paperclipai/adapter-utils";
import type { AgentLifecycleOperation } from "@paperclipai/shared";
import * as serverAdapters from "../adapters/index.js";
import * as environmentTests from "../services/agent-environment-test.js";
import {
  agentHarnessVerificationService,
  harnessRunnerImageIdentity,
  summarizeHarnessTest,
} from "../services/agent-harness-verification.js";
import { configureAgentLifecycle } from "../services/agent-lifecycle.js";
import { createLifecycleDriver } from "../services/agent-lifecycle-driver.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { agentRoutes } from "../routes/agents.js";
import { closeTestDatabase, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const realEnvironmentTests = environmentTests.agentEnvironmentTestService;
const IMAGE = `registry.example.test/runner@sha256:${"a".repeat(64)}`;

describe("harness test summary", () => {
  it("keeps code, level and message, never detail or hint", () => {
    const summary = summarizeHarnessTest({ status: "fail", testedAt: "2026-12-01T00:00:00.000Z", checks: [
      { code: "claude_hello_probe_timed_out", level: "error", message: "The probe timed out", detail: "stdout: secret-ish", hint: "retry" },
    ] }, { failureCode: "harness_probe_timed_out", runner: null, lifecycleOperationId: "op-1", lifecycleVersion: 3, attempts: 2 });
    expect(summary).toEqual({
      testedAt: "2026-12-01T00:00:00.000Z", status: "fail", passed: false, failureCode: "harness_probe_timed_out",
      checks: [{ code: "claude_hello_probe_timed_out", level: "error", message: "The probe timed out" }],
      runner: null, lifecycleOperationId: "op-1", lifecycleVersion: 3, attempts: 2,
    });
    expect(JSON.stringify(summary)).not.toContain("secret-ish");
  });

  it("names an immutable image by ref and digest only", () => {
    expect(harnessRunnerImageIdentity(IMAGE)).toEqual({ image: IMAGE, imageDigest: `sha256:${"a".repeat(64)}` });
    expect(harnessRunnerImageIdentity("registry.example.test/runner:latest")).toEqual({ image: null, imageDigest: null });
    expect(harnessRunnerImageIdentity(undefined)).toEqual({ image: null, imageDigest: null });
  });
});

(support.supported ? describe : describe.skip)("last harness test persistence and read route", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  let companyId: string;
  let fixture = 0;
  const release = vi.fn<(status?: "released" | "failed") => Promise<void>>();
  const passed: AdapterEnvironmentTestResult = {
    adapterType: "claude_local", status: "pass", testedAt: "2026-12-01T10:00:00.000Z",
    checks: [{ code: "claude_hello_probe_passed", level: "info", message: "Claude hello probe succeeded.", detail: "probe output" }],
  };
  const failed: AdapterEnvironmentTestResult = {
    adapterType: "claude_local", status: "fail", testedAt: "2026-12-01T11:00:00.000Z",
    checks: [{ code: "claude_command_unresolvable", level: "error", message: "Command is not executable.", hint: "install claude" }],
  };
  const operation = (attempts: number): AgentLifecycleOperation => ({
    id: randomUUID(), hostComplete: false, completedPluginIds: [], attempts,
    leaseHolder: { bootId: "boot-1", pid: 42, hostHash: "host-hash", processStartedAt: null },
    responsibleUserId: "responsible-user",
  });
  const current = (id: string) => db.select().from(agents).where(eq(agents.id, id)).then(rows => rows[0]!);

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "paperclip-last-harness-test-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    database = await startEmbeddedPostgresTestDatabase("paperclip-last-harness-test-");
    db = createDb(database.connectionString);
  }, 120_000);

  beforeEach(async () => {
    release.mockReset().mockResolvedValue(undefined);
    vi.spyOn(environmentTests, "agentEnvironmentTestService").mockImplementation((database, manager) => ({
      ...realEnvironmentTests(database, manager),
      resolveAdapterTestEnvironmentId: vi.fn().mockResolvedValue(null),
      resolveAdapterTestExecutionContext: vi.fn().mockResolvedValue({
        executionTarget: null, environmentName: "Fixture target", fallbackChecks: [], release,
      }),
    }));
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Last harness test", issuePrefix: `LHT${++fixture}` });
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => {
    await closeTestDatabase(db, database);
    vi.unstubAllEnvs();
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function verifyingAgent(attempts = 1) {
    const [agent] = await db.insert(agents).values({ companyId, name: `Verifier target ${randomUUID()}`, adapterType: "claude_local",
      adapterConfig: { model: "claude-sonnet-4-5" }, status: "paused", lifecycleState: "verifying", lifecycleVersion: 4,
      lifecycleOperation: operation(attempts) }).returning();
    return agent!;
  }

  it("records a passing test and keeps it when the agent becomes ready", async () => {
    vi.spyOn(serverAdapters.requireServerAdapter("claude_local"), "testEnvironment").mockResolvedValue(passed);
    const agent = await verifyingAgent();
    const worker = configureAgentLifecycle(db, createLifecycleDriver(db, {} as PluginWorkerManager));
    try { await worker.process(agent.id); } finally { await worker.stop(); }
    const ready = await current(agent.id);
    expect(ready.lifecycleState).toBe("ready");
    expect(ready.lifecycleOperation!.id).not.toBe(agent.lifecycleOperation!.id);
    expect(ready.lifecycleOperation!.lastHarnessTest).toEqual({
      testedAt: "2026-12-01T10:00:00.000Z", status: "pass", passed: true, failureCode: null,
      checks: [{ code: "claude_hello_probe_passed", level: "info", message: "Claude hello probe succeeded." }],
      runner: { kind: "local", environmentId: null, image: null, imageDigest: null },
      lifecycleOperationId: agent.lifecycleOperation!.id, lifecycleVersion: 4, attempts: 2,
    });
  });

  it("records a failing test with its mapped failure code", async () => {
    vi.spyOn(serverAdapters.requireServerAdapter("claude_local"), "testEnvironment").mockResolvedValue(failed);
    const agent = await verifyingAgent(3);
    await expect(agentHarnessVerificationService(db, {} as PluginWorkerManager).verify(agent))
      .rejects.toMatchObject({ code: "harness_command_unavailable" });
    expect(release).toHaveBeenCalledExactlyOnceWith("failed");
    const saved = (await current(agent.id)).lifecycleOperation!;
    expect(saved.lastHarnessTest).toEqual({
      testedAt: "2026-12-01T11:00:00.000Z", status: "fail", passed: false, failureCode: "harness_command_unavailable",
      checks: [{ code: "claude_command_unresolvable", level: "error", message: "Command is not executable." }],
      runner: { kind: "local", environmentId: null, image: null, imageDigest: null },
      lifecycleOperationId: agent.lifecycleOperation!.id, lifecycleVersion: 4, attempts: 3,
    });
    // The rest of the operation is untouched.
    expect(saved).toMatchObject({ id: agent.lifecycleOperation!.id, attempts: 3, responsibleUserId: "responsible-user" });
  });

  it("does not overwrite a newer lifecycle version with a superseded test", async () => {
    const agent = await verifyingAgent();
    vi.spyOn(serverAdapters.requireServerAdapter("claude_local"), "testEnvironment").mockImplementation(async () => {
      await db.update(agents).set({ lifecycleVersion: 5 }).where(eq(agents.id, agent.id));
      return failed;
    });
    await expect(agentHarnessVerificationService(db, {} as PluginWorkerManager).verify(agent)).rejects.toBeTruthy();
    expect((await current(agent.id)).lifecycleOperation!.lastHarnessTest).toBeUndefined();
  });

  it("serves the lifecycle view to same-company readers only, without lease or responsible-user fields", async () => {
    const foreignCompanyId = randomUUID(), readerId = randomUUID(), userId = randomUUID(), token = randomUUID();
    const summary = summarizeHarnessTest(passed, { failureCode: null,
      runner: { kind: "sandbox", environmentId: randomUUID(), ...harnessRunnerImageIdentity(IMAGE) },
      lifecycleOperationId: "op-verify", lifecycleVersion: 4, attempts: 1 });
    await db.insert(companies).values({ id: foreignCompanyId, name: "Foreign", issuePrefix: `LHF${fixture}` });
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    const [target] = await db.insert(agents).values({ companyId, name: "Builder", lifecycleState: "ready", lifecycleVersion: 5,
      lifecycleOperation: { ...operation(1), lastHarnessTest: summary } }).returning();
    const [foreign] = await db.insert(agents).values({ companyId: foreignCompanyId, name: "Foreign builder",
      lifecycleOperation: { ...operation(1), lastHarnessTest: summary } }).returning();
    await db.insert(agents).values({ id: readerId, companyId, name: "Verifier" });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "operator" },
      { companyId, principalType: "agent", principalId: readerId, membershipRole: "member" },
    ]);
    await db.insert(agentApiKeys).values({ companyId, agentId: readerId, name: "Verifier", responsibleUserId: userId,
      keyHash: createHash("sha256").update(token).digest("hex") });
    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "authenticated" }));
    app.use("/api", agentRoutes(db));
    app.use(errorHandler);
    const get = (url: string) => request(app).get(`/api${url}`).set("Authorization", `Bearer ${token}`);

    const read = await get(`/agents/${target!.id}/lifecycle`);
    expect(read.status).toBe(200);
    expect(read.body).toEqual({
      agentId: target!.id, companyId, lifecycleState: "ready", lifecycleVersion: 5, lifecycleError: null,
      operation: { id: target!.lifecycleOperation!.id, hostComplete: false, completedPluginIds: [], attempts: 1 },
      lastHarnessTest: { ...summary, runner: { ...summary.runner, imageDigest: `sha256:${"a".repeat(64)}`, image: IMAGE } },
    });
    expect(JSON.stringify(read.body)).not.toMatch(/leaseHolder|responsible-user|host-hash/);
    expect((await get(`/agents/${foreign!.id}/lifecycle`)).status).toBe(404);
    expect((await get(`/agents/${randomUUID()}/lifecycle`)).status).toBe(404);
    expect((await request(app).get(`/api/agents/${target!.id}/lifecycle`)).status).toBe(404);
  }, 120_000);
});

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
} from "../services/agent-harness-verification.js";
import {
  harnessRunnerImageIdentity,
  publicHarnessTestCheckMessage,
  summarizeHarnessTest,
} from "../services/agent-harness-test-summary.js";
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
  it("replaces adapter diagnostic messages with fixed public summaries and drops detail/hint", () => {
    const summary = summarizeHarnessTest({ status: "fail", testedAt: "2026-12-01T00:00:00.000Z", checks: [
      { code: "claude_hello_probe_timed_out", level: "error", message: "Raw error: Bearer canary-err-secret", detail: "stdout: secret-ish", hint: "retry" },
    ] }, { failureCode: "harness_probe_timed_out", runner: null, lifecycleOperationId: "op-1", lifecycleVersion: 3, attempts: 2 });
    expect(summary).toEqual({
      testedAt: "2026-12-01T00:00:00.000Z", status: "fail", passed: false, failureCode: "harness_probe_timed_out",
      checks: [{ code: "claude_hello_probe_timed_out", level: "error", message: "Adapter hello probe timed out." }],
      runner: null, lifecycleOperationId: "op-1", lifecycleVersion: 3, attempts: 2,
    });
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("secret-ish");
    expect(serialized).not.toContain("canary-err-secret");
  });

  it("never copies URL credentials, query tokens, raw errors, or malformed check codes", () => {
    const summary = summarizeHarnessTest({
      status: "fail",
      testedAt: "2026-12-01T00:00:00.000Z",
      checks: [
        {
          code: "openclaw_gateway_url_valid",
          level: "info",
          message: "Configured gateway URL: wss://alice:canary-userinfo-pw@gw.internal:8443/ws?token=canary-query-tok",
        },
        {
          code: "openclaw_gateway_url_invalid",
          level: "error",
          message: "Invalid URL: wss://bob:canary-invalid-pw@gw.internal/?api_key=canary-invalid-tok",
        },
        {
          code: "custom_adapter_unknown_check",
          level: "warn",
          message: "Error: ECONNREFUSED https://svc:canary-raw-err-pw@secret.internal/?secret=canary-raw-err-tok",
          detail: "canary-detail-tok",
          hint: "canary-hint-tok",
        },
        {
          code: "https://u:canary-bad-code-pw@evil.internal/?t=canary-bad-code-tok",
          level: "error",
          message: "canary-bad-code-msg",
        },
        {
          code: "toString",
          level: "info",
          message: "canary-proto-msg",
        },
      ],
    }, { failureCode: "harness_test_failed", runner: null, lifecycleOperationId: "op-canary", lifecycleVersion: 2, attempts: 1 });

    expect(summary.checks).toEqual([
      { code: "openclaw_gateway_url_valid", level: "info", message: "OpenClaw gateway URL is configured." },
      { code: "openclaw_gateway_url_invalid", level: "error", message: "OpenClaw gateway URL is invalid." },
      { code: "custom_adapter_unknown_check", level: "warn", message: "Harness check reported a warning." },
      { code: "unknown_check", level: "error", message: "Harness check failed." },
      { code: "toString", level: "info", message: "Harness check passed." },
    ]);
    const serialized = JSON.stringify(summary);
    for (const canary of [
      "canary-userinfo-pw",
      "canary-query-tok",
      "canary-invalid-pw",
      "canary-invalid-tok",
      "canary-raw-err-pw",
      "canary-raw-err-tok",
      "canary-detail-tok",
      "canary-hint-tok",
      "canary-bad-code-pw",
      "canary-bad-code-tok",
      "canary-bad-code-msg",
      "canary-proto-msg",
      "gw.internal",
      "secret.internal",
      "evil.internal",
    ]) {
      expect(serialized).not.toContain(canary);
    }
    expect(publicHarnessTestCheckMessage("unknown_custom_code", "info")).toBe("Harness check passed.");
    expect(publicHarnessTestCheckMessage("unknown_custom_code", "warn")).toBe("Harness check reported a warning.");
    expect(publicHarnessTestCheckMessage("unknown_custom_code", "error")).toBe("Harness check failed.");
  });

  it("names an immutable image by ref and digest only", () => {
    expect(harnessRunnerImageIdentity(IMAGE)).toEqual({ image: IMAGE, imageDigest: `sha256:${"a".repeat(64)}` });
    expect(harnessRunnerImageIdentity("registry.example.test/runner:latest")).toEqual({ image: null, imageDigest: null });
    expect(harnessRunnerImageIdentity("registry.example.test/runner?token=secret@sha256:" + "a".repeat(64))).toEqual({ image: null, imageDigest: null });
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
      checks: [{ code: "claude_hello_probe_passed", level: "info", message: "Adapter hello probe succeeded." }],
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
      checks: [{ code: "claude_command_unresolvable", level: "error", message: "Adapter command could not be resolved." }],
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

  it("strips credential-bearing URLs and raw error messages from both stored JSON and GET output", async () => {
    const readerId = randomUUID(), userId = randomUUID(), token = randomUUID();
    const credentialLeakingResult: AdapterEnvironmentTestResult = {
      adapterType: "claude_local",
      status: "fail",
      testedAt: "2026-12-01T12:00:00.000Z",
      checks: [
        {
          code: "openclaw_gateway_url_valid",
          level: "info",
          message: "Configured gateway URL: wss://svc:canary-url-pass@gateway.private:9443/ws?token=canary-url-token",
        },
        {
          code: "openclaw_gateway_probe_failed",
          level: "error",
          message: "Gateway handshake failed: Bearer sk-canary-raw-error-99",
          detail: "raw stderr: canary-stderr-secret",
          hint: "canary-hint-secret",
        },
        {
          code: "custom_provider_probe_error",
          level: "error",
          message: "Unhandled error connecting to https://user:canary-unknown-pass@internal.host/?key=canary-unknown-key",
        },
      ],
    };
    vi.spyOn(serverAdapters.requireServerAdapter("claude_local"), "testEnvironment").mockResolvedValue(credentialLeakingResult);
    const agent = await verifyingAgent(2);
    await expect(agentHarnessVerificationService(db, {} as PluginWorkerManager).verify(agent))
      .rejects.toMatchObject({ code: "harness_test_failed" });

    // 1. Stored JSON in Postgres must contain useful check codes and zero canary strings.
    const savedRow = await current(agent.id);
    const storedSummary = savedRow.lifecycleOperation!.lastHarnessTest!;
    expect(storedSummary.checks).toEqual([
      { code: "openclaw_gateway_url_valid", level: "info", message: "OpenClaw gateway URL is configured." },
      { code: "openclaw_gateway_probe_failed", level: "error", message: "OpenClaw gateway probe failed." },
      { code: "custom_provider_probe_error", level: "error", message: "Harness check failed." },
    ]);
    const storedJson = JSON.stringify(savedRow.lifecycleOperation);

    // 2. GET /api/agents/:id/lifecycle must return the same safe summary and zero canary strings.
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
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

    const read = await request(app).get(`/api/agents/${agent.id}/lifecycle`).set("Authorization", `Bearer ${token}`);
    expect(read.status).toBe(200);
    expect(read.body.lastHarnessTest.checks).toEqual(storedSummary.checks);
    const responseJson = JSON.stringify(read.body);

    const canaries = [
      "canary-url-pass",
      "canary-url-token",
      "gateway.private",
      "sk-canary-raw-error-99",
      "canary-stderr-secret",
      "canary-hint-secret",
      "canary-unknown-pass",
      "canary-unknown-key",
      "internal.host",
    ];
    for (const canary of canaries) {
      expect(storedJson).not.toContain(canary);
      expect(responseJson).not.toContain(canary);
    }

    // 3. Defense in depth: even a legacy pre-fix row already in Postgres with raw
    // credential-bearing messages is scrubbed on GET /api/agents/:id/lifecycle.
    const [legacyAgent] = await db.insert(agents).values({
      companyId,
      name: "Legacy stored builder",
      lifecycleState: "ready",
      lifecycleVersion: 2,
      lifecycleOperation: {
        ...operation(1),
        lastHarnessTest: {
          testedAt: "2026-12-01T12:00:00.000Z",
          status: "fail",
          passed: false,
          failureCode: "harness_test_failed",
          checks: [
            {
              code: "openclaw_gateway_url_valid",
              level: "info",
              message: "Configured gateway URL: wss://legacy:canary-legacy-pw@legacy.internal/?token=canary-legacy-tok",
            },
          ],
          runner: { kind: "local", environmentId: null, image: null, imageDigest: null },
          lifecycleOperationId: "op-legacy",
          lifecycleVersion: 2,
          attempts: 1,
        },
      },
    }).returning();
    const legacyRead = await request(app).get(`/api/agents/${legacyAgent!.id}/lifecycle`).set("Authorization", `Bearer ${token}`);
    expect(legacyRead.status).toBe(200);
    expect(legacyRead.body.lastHarnessTest.checks).toEqual([
      { code: "openclaw_gateway_url_valid", level: "info", message: "OpenClaw gateway URL is configured." },
    ]);
    expect(JSON.stringify(legacyRead.body)).not.toContain("canary-legacy-pw");
    expect(JSON.stringify(legacyRead.body)).not.toContain("canary-legacy-tok");
    expect(JSON.stringify(legacyRead.body)).not.toContain("legacy.internal");
  }, 120_000);
});

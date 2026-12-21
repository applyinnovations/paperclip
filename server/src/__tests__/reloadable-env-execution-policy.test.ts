import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  activityLog,
  closeRegisteredClients,
  companies,
  createDb,
  environments,
  instanceSettings,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { environmentService } from "../services/environments.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { bootstrapExecutionPolicyFromEnv } from "../services/execution-policy-bootstrap.js";
import { createReloadableEnv } from "../services/reloadable-env.js";
import {
  RELOADABLE_ENV_ACTIVITY_ACTION,
  RELOADABLE_ENV_KEYS,
  startReloadableEnv,
} from "../services/reloadable-env-settings.js";

const externalTestDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
if (externalTestDatabaseUrl && !new URL(externalTestDatabaseUrl).pathname.endsWith("_test")) {
  throw new Error("Reloadable env tests require an isolated database ending in _test");
}
const embeddedPostgresSupport = externalTestDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres reloadable env tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const silent = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const ONE_CPU = '{"requests":{"cpu":"1"}}';
const TWO_CPUS = '{"requests":{"cpu":"2"}}';

describeEmbeddedPostgres("PAPERCLIP_RELOADABLE_ENV_DIR execution policy", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    if (externalTestDatabaseUrl) {
      db = createDb(externalTestDatabaseUrl);
      stopDb = () => closeRegisteredClients(externalTestDatabaseUrl);
    } else {
      const started = await startEmbeddedPostgresTestDatabase("reloadable-env-execution-policy");
      stopDb = started.cleanup;
      db = createDb(started.connectionString);
    }
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    await db.delete(activityLog);
    await db.delete(environments);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await stopDb?.();
  });

  /**
   * A server as startup leaves it: the directory loaded into `env`, the
   * execution policy bootstrapped from it, and the reload started on the
   * shared delivery-work coordinator. `database` is what the reload writes
   * through, so a test can make it fail.
   */
  async function startServer(database: typeof db, files: Record<string, string> = { PAPERCLIP_K8S_DEFAULT_RESOURCES: ONE_CPU }) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Acme", status: "active" });
    const dir = mkdtempSync(path.join(os.tmpdir(), "reloadable-env-policy-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    for (const [key, value] of Object.entries(files)) writeFileSync(path.join(dir, key), value);
    const env: NodeJS.ProcessEnv = { PAPERCLIP_EXECUTION_MODE: "kubernetes", PAPERCLIP_K8S_BACKEND: "job" };
    const reloadableEnv = createReloadableEnv({ dir, env, allowedKeys: RELOADABLE_ENV_KEYS, logger: silent, debounceMs: 10 });
    reloadableEnv.loadAtStartup();
    await bootstrapExecutionPolicyFromEnv(db, env);

    const deliveryWork = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: () => {} });
    cleanups.push(() => deliveryWork.stop());
    const worker = startReloadableEnv(reloadableEnv, { db: database, deliveryWork, env, retryMs: 50 })!;
    await worker.ready;
    return { companyId, dir, env, reloadableEnv, worker };
  }

  async function defaultResources(companyId: string) {
    const environment = await environmentService(db).findKubernetesEnvironment(companyId);
    return (environment?.config as { defaultResources?: unknown } | undefined)?.defaultResources;
  }

  async function allowedSandboxProviders() {
    return (await instanceSettingsService(db).getGeneral()).allowedSandboxProviders ?? [];
  }

  /** Makes every write to the environments table fail until the returned function is called. */
  async function failEnvironmentWrites() {
    await db.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION reloadable_env_test_fail_write() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'environment write failed'; END
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER reloadable_env_test_fail_write BEFORE INSERT OR UPDATE ON environments
        FOR EACH ROW EXECUTE FUNCTION reloadable_env_test_fail_write();
    `));
    let restored = false;
    const restore = async () => {
      if (restored) return;
      restored = true;
      await db.execute(sql.raw(`
        DROP TRIGGER IF EXISTS reloadable_env_test_fail_write ON environments;
        DROP FUNCTION IF EXISTS reloadable_env_test_fail_write();
      `));
    };
    cleanups.push(restore);
    return restore;
  }

  async function recordedChanges() {
    const rows = await db.select().from(activityLog).where(eq(activityLog.action, RELOADABLE_ENV_ACTIVITY_ACTION));
    return rows.map((row) => (row.details as { changes: unknown }).changes);
  }

  it("updates the managed Kubernetes environment row when the directory changes", async () => {
    const server = await startServer(db);
    expect(await defaultResources(server.companyId)).toEqual({ requests: { cpu: "1" } });

    writeFileSync(path.join(server.dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), TWO_CPUS);
    server.worker.wake();

    await vi.waitFor(async () => {
      expect(await defaultResources(server.companyId)).toEqual({ requests: { cpu: "2" } });
    }, { timeout: 10_000, interval: 50 });
    await vi.waitFor(async () => {
      expect(await recordedChanges()).toEqual([
        [{ key: "PAPERCLIP_K8S_DEFAULT_RESOURCES", previous: ONE_CPU, value: TWO_CPUS }],
      ]);
    }, { timeout: 10_000, interval: 50 });
    expect(server.reloadableEnv.hasPendingWork()).toBe(false);
  }, 60_000);

  it("retries a change the database failed to take until the environment row has it, without a new ConfigMap change", async () => {
    // The first query the reload makes fails, as during a database restart.
    let failNextQuery = false;
    const flaky = new Proxy(db, {
      get(target, property) {
        if (failNextQuery && (property === "select" || property === "insert" || property === "update" || property === "transaction")) {
          failNextQuery = false;
          throw new Error("connection terminated unexpectedly");
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const server = await startServer(flaky);

    failNextQuery = true;
    writeFileSync(path.join(server.dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), TWO_CPUS);
    server.worker.wake();

    // The failed attempt leaves the change pending and records nothing.
    await vi.waitFor(() => expect(failNextQuery).toBe(false), { timeout: 10_000, interval: 10 });
    // The retry, on the coordinator's retry deadline, applies it.
    await vi.waitFor(async () => {
      expect(await defaultResources(server.companyId)).toEqual({ requests: { cpu: "2" } });
    }, { timeout: 10_000, interval: 50 });
    await vi.waitFor(async () => {
      expect(await recordedChanges()).toEqual([
        [{ key: "PAPERCLIP_K8S_DEFAULT_RESOURCES", previous: ONE_CPU, value: TWO_CPUS }],
      ]);
    }, { timeout: 10_000, interval: 50 });
    expect(server.env.PAPERCLIP_K8S_DEFAULT_RESOURCES).toBe(TWO_CPUS);
    expect(server.reloadableEnv.hasPendingWork()).toBe(false);
  }, 60_000);

  it("puts a partly applied change back when the directory reverts before the retry", async () => {
    // The bootstrap writes instance settings first and the environment row
    // after it, so a failed environment write leaves the new providers live.
    const server = await startServer(db, {
      PAPERCLIP_K8S_DEFAULT_RESOURCES: ONE_CPU,
      PAPERCLIP_EXECUTION_ALLOWED_SANDBOX_PROVIDERS: "alpha",
    });
    expect(await allowedSandboxProviders()).toEqual(["alpha"]);
    const restoreEnvironmentWrites = await failEnvironmentWrites();

    writeFileSync(path.join(server.dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), TWO_CPUS);
    writeFileSync(path.join(server.dir, "PAPERCLIP_EXECUTION_ALLOWED_SANDBOX_PROVIDERS"), "alpha,beta");
    server.worker.wake();
    await vi.waitFor(async () => {
      expect(await allowedSandboxProviders()).toEqual(["alpha", "beta"]);
    }, { timeout: 10_000, interval: 50 });
    expect(await defaultResources(server.companyId)).toEqual({ requests: { cpu: "1" } });
    expect(server.reloadableEnv.hasPendingWork()).toBe(true);

    // The operator reverts to what was last applied in full, while the
    // environment write still fails; then the database recovers.
    writeFileSync(path.join(server.dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), ONE_CPU);
    writeFileSync(path.join(server.dir, "PAPERCLIP_EXECUTION_ALLOWED_SANDBOX_PROVIDERS"), "alpha");
    server.worker.wake();
    await vi.waitFor(() => {
      expect(server.env.PAPERCLIP_EXECUTION_ALLOWED_SANDBOX_PROVIDERS).toBe("alpha");
      expect(server.env.PAPERCLIP_K8S_DEFAULT_RESOURCES).toBe(ONE_CPU);
    }, { timeout: 10_000, interval: 10 });
    await restoreEnvironmentWrites();

    // Both writes converge on the reverted values with no further ConfigMap edit.
    await vi.waitFor(async () => {
      expect(await allowedSandboxProviders()).toEqual(["alpha"]);
      expect(server.reloadableEnv.hasPendingWork()).toBe(false);
    }, { timeout: 10_000, interval: 50 });
    expect(await defaultResources(server.companyId)).toEqual({ requests: { cpu: "1" } });
    // Nothing but the startup values was ever in effect everywhere, so nothing is recorded.
    expect(await recordedChanges()).toEqual([]);
  }, 60_000);
});

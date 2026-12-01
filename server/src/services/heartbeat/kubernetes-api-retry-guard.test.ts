import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, environmentLeases, environments, heartbeatRuns } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { KubernetesApiUnavailableError } from "../kubernetes-api-unavailable-error.js";
import { remoteTerminationReceipt } from "../remote-execution-termination.js";
import { assertKubernetesApiRetryPredecessorsStopped, type KubernetesApiRetryGuardDependencies } from "./kubernetes-api-retry-guard.js";

const support = await getEmbeddedPostgresTestSupport();
const external = process.env.PAPERCLIP_TEST_DATABASE_URL;

describe.skipIf(!support.supported && !external)("Kubernetes API retry guard", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;

  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("kubernetes-api-retry-guard-");
    db = createDb(external ?? database!.connectionString);
    await db.execute(sql`set client_min_messages = warning`);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });
  beforeEach(async () => { await db.execute(sql`truncate table companies, environments restart identity cascade`); });

  async function seed() {
    const [company] = await db.insert(companies).values({ name: "Guard", issuePrefix: `G${randomUUID().slice(0, 6)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company!.id, name: "Agent", adapterType: "claude_local" }).returning();
    const [environment] = await db.insert(environments).values({ name: "Kubernetes", driver: "sandbox" }).returning();
    const insertRun = async (patch: Partial<typeof heartbeatRuns.$inferInsert>) => (await db.insert(heartbeatRuns).values({
      companyId: company!.id, agentId: agent!.id, status: "failed", runtimeMode: "legacy", ...patch,
    }).returning())[0]!;
    const insertLease = async (runId: string) => (await db.insert(environmentLeases).values({
      companyId: company!.id, environmentId: environment!.id, heartbeatRunId: runId, status: "active",
      provider: "kubernetes", providerLeaseId: `pc-${randomUUID().slice(0, 8)}`, metadata: { driver: "sandbox" },
    }).returning())[0]!;
    return { companyId: company!.id, insertRun, insertLease };
  }

  // What a successful provider release records: the sandbox is confirmed gone.
  async function recordDestroyed(leaseId: string) {
    const [lease] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
    await db.update(environmentLeases).set({ status: "released", cleanupStatus: "success", releasedAt: new Date(),
      metadata: { ...lease!.metadata, remoteExecutionTermination: remoteTerminationReceipt(lease!, { providerLeaseId: lease!.providerLeaseId, state: "destroyed" }) },
    }).where(and(eq(environmentLeases.id, leaseId)));
  }

  function deps(onRelease: (runId: string) => Promise<void> = async () => undefined) {
    return {
      releaseEnvironmentLeasesForRun: vi.fn<KubernetesApiRetryGuardDependencies["releaseEnvironmentLeasesForRun"]>(async ({ runId }) => onRelease(runId)),
      confirmReleasedRunLeaseTermination: vi.fn<KubernetesApiRetryGuardDependencies["confirmReleasedRunLeaseTermination"]>(async () => 0),
    };
  }

  it("blocks the retry while the interrupted run's sandbox cannot be confirmed stopped", async () => {
    const f = await seed();
    const interrupted = await f.insertRun({ errorCode: "kubernetes_api_unavailable", error: "connect ECONNREFUSED 10.96.0.1:443" });
    await f.insertLease(interrupted.id);
    const retry = await f.insertRun({ status: "running", retryOfRunId: interrupted.id });
    // The API server is still down: the release attempt records no receipt.
    const guard = deps();
    await expect(assertKubernetesApiRetryPredecessorsStopped(db, retry, guard)).rejects.toBeInstanceOf(KubernetesApiUnavailableError);
    expect(guard.releaseEnvironmentLeasesForRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      runId: interrupted.id, companyId: f.companyId, status: "failed" }));
  });

  it("lets the retry start once releasing the interrupted run's sandbox confirms it is gone", async () => {
    const f = await seed();
    const interrupted = await f.insertRun({ errorCode: "kubernetes_api_unavailable" });
    const lease = await f.insertLease(interrupted.id);
    const retry = await f.insertRun({ status: "running", retryOfRunId: interrupted.id });
    const guard = deps(async () => recordDestroyed(lease.id));
    await expect(assertKubernetesApiRetryPredecessorsStopped(db, retry, guard)).resolves.toBeUndefined();
    expect(guard.releaseEnvironmentLeasesForRun).toHaveBeenCalledOnce();
  });

  it("does not release again when the sandbox already has a termination receipt", async () => {
    const f = await seed();
    const interrupted = await f.insertRun({ errorCode: "kubernetes_api_unavailable" });
    await recordDestroyed((await f.insertLease(interrupted.id)).id);
    const retry = await f.insertRun({ status: "running", retryOfRunId: interrupted.id });
    const guard = deps();
    await assertKubernetesApiRetryPredecessorsStopped(db, retry, guard);
    expect(guard.releaseEnvironmentLeasesForRun).not.toHaveBeenCalled();
  });

  it("checks the original run through a retry that failed before acquiring a sandbox", async () => {
    const f = await seed();
    const original = await f.insertRun({ errorCode: "kubernetes_api_unavailable" });
    await f.insertLease(original.id);
    const firstRetry = await f.insertRun({ errorCode: "kubernetes_api_unavailable", retryOfRunId: original.id });
    const secondRetry = await f.insertRun({ status: "running", retryOfRunId: firstRetry.id });
    const guard = deps();
    await expect(assertKubernetesApiRetryPredecessorsStopped(db, secondRetry, guard)).rejects.toBeInstanceOf(KubernetesApiUnavailableError);
    expect(guard.releaseEnvironmentLeasesForRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ runId: original.id }));
  });

  it("ignores retries of other failures", async () => {
    const f = await seed();
    const lost = await f.insertRun({ errorCode: "adapter_failed" });
    await f.insertLease(lost.id);
    const retry = await f.insertRun({ status: "running", retryOfRunId: lost.id });
    const guard = deps();
    await assertKubernetesApiRetryPredecessorsStopped(db, retry, guard);
    expect(guard.releaseEnvironmentLeasesForRun).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  PluginEnvironmentAcquisitionError,
  environmentAcquireErrorData,
} from "@paperclipai/plugin-sdk";
import type { Db } from "@paperclipai/db";
import type { Environment, EnvironmentLease } from "@paperclipai/shared";
import { createProcessMetricsRegistry } from "../process-metrics.js";
import { captureEnvironmentAcquisitionDiagnostic } from "./environment-acquisition-diagnostics.js";
import { EnvironmentProviderUnavailableError } from "./environment-provider-unavailable-error.js";
import {
  classifyEnvironmentCapabilities,
  environmentRuntimeService,
  type EnvironmentRuntimeDriver,
} from "./environment-runtime.js";
import {
  ENVIRONMENT_ACQUIRE_DURATION_BUCKETS,
  classifyEnvironmentAcquireFailureOutcome,
  normalizeEnvironmentAcquireProvider,
  recordEnvironmentAcquireDuration,
  resetEnvironmentAcquireMetricsForTest,
  resolveEnvironmentAcquireProvider,
} from "./environment-acquire-metrics.js";

function makeEnvironment(overrides: Partial<Environment> = {}): Environment {
  return {
    id: "env-1",
    name: "Secret Tenant Sandbox Name",
    description: null,
    driver: "sandbox",
    status: "active",
    config: { provider: "kubernetes", reuseLease: false },
    envVars: {},
    metadata: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeLease(overrides: Partial<EnvironmentLease> = {}): EnvironmentLease {
  return {
    id: "lease-1",
    companyId: "company-1",
    environmentId: "env-1",
    executionWorkspaceId: null,
    issueId: "issue-1",
    heartbeatRunId: "run-1",
    status: "active",
    leasePolicy: "ephemeral",
    provider: "kubernetes",
    providerLeaseId: "sandbox-1",
    acquiredAt: new Date(),
    lastUsedAt: new Date(),
    expiresAt: null,
    releasedAt: null,
    failureReason: null,
    cleanupStatus: null,
    metadata: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe("environment acquire duration metrics", () => {
  beforeEach(() => {
    resetEnvironmentAcquireMetricsForTest();
  });

  describe("provider label normalization", () => {
    it("resolves built-in and known sandbox providers to bounded keys", () => {
      expect(resolveEnvironmentAcquireProvider(makeEnvironment({ driver: "local", config: {} }))).toBe("local");
      expect(resolveEnvironmentAcquireProvider(makeEnvironment({ driver: "ssh", config: { host: "10.0.0.1" } }))).toBe("ssh");
      expect(resolveEnvironmentAcquireProvider(makeEnvironment({ driver: "sandbox", config: { provider: "kubernetes" } }))).toBe("kubernetes");
      expect(resolveEnvironmentAcquireProvider(makeEnvironment({ driver: "sandbox", config: { provider: "  Kubernetes  " } }))).toBe("kubernetes");
      expect(resolveEnvironmentAcquireProvider(makeEnvironment({ driver: "sandbox", config: { provider: "mac-lanes" } }))).toBe("mac-lanes");
      expect(resolveEnvironmentAcquireProvider(makeEnvironment({ driver: "sandbox", config: { provider: "daytona" } }))).toBe("daytona");
      expect(resolveEnvironmentAcquireProvider(makeEnvironment({ driver: "sandbox", config: { provider: "fake" } }))).toBe("fake");
    });

    it("resolves plugin environments to known provider keys or bounded 'plugin'", () => {
      expect(
        resolveEnvironmentAcquireProvider(
          makeEnvironment({
            driver: "plugin",
            config: { pluginKey: "acme.custom", driverKey: "workspace-launcher", driverConfig: {} },
          }),
        ),
      ).toBe("plugin");
      expect(
        resolveEnvironmentAcquireProvider(
          makeEnvironment({
            driver: "plugin",
            config: { pluginKey: "paperclip.k8s", driverKey: "kubernetes", driverConfig: {} },
          }),
        ),
      ).toBe("kubernetes");
      expect(
        resolveEnvironmentAcquireProvider(
          makeEnvironment({
            driver: "plugin",
            config: {},
            pluginDriver: { pluginKey: "acme.mac", driverKey: "mac-lanes" },
          }),
        ),
      ).toBe("mac-lanes");
    });

    it("collapses unknown or arbitrary provider strings to 'other'", () => {
      expect(
        resolveEnvironmentAcquireProvider(
          makeEnvironment({ driver: "sandbox", config: { provider: "customer-acme-private-provider" } }),
        ),
      ).toBe("other");
      expect(
        resolveEnvironmentAcquireProvider(makeEnvironment({ driver: "sandbox", config: {} })),
      ).toBe("other");
      expect(
        resolveEnvironmentAcquireProvider(
          makeEnvironment({ driver: "unexpected-driver" as Environment["driver"], config: {} }),
        ),
      ).toBe("other");
      expect(normalizeEnvironmentAcquireProvider("arbitrary-user-input")).toBe("other");
      expect(normalizeEnvironmentAcquireProvider("")).toBe("other");
      expect(normalizeEnvironmentAcquireProvider(null)).toBe("other");
    });
  });

  describe("failure outcome classification", () => {
    it("classifies RPC timeouts, acquisition deadline diagnostics, and timeout errnos/HTTP statuses as timeout", () => {
      expect(
        classifyEnvironmentAcquireFailureOutcome(
          new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.TIMEOUT, message: "RPC call timed out" }),
        ),
      ).toBe("timeout");

      const acquisitionTimeout = new PluginEnvironmentAcquisitionError("Daytona timed out", {
        phase: "create",
        elapsedMs: 300_000,
        budgetMs: 300_000,
      });
      expect(
        classifyEnvironmentAcquireFailureOutcome(
          new JsonRpcCallError({
            code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
            message: "acquisition timed out",
            data: environmentAcquireErrorData(acquisitionTimeout),
          }),
        ),
      ).toBe("timeout");

      const capturedError = new Error("wrapped acquisition error");
      captureEnvironmentAcquisitionDiagnostic(
        capturedError,
        { companyId: "company-1", environmentId: "env-1", runId: "run-1" },
        { phase: "create", elapsedMs: 120_000, budgetMs: 120_000 },
      );
      expect(
        classifyEnvironmentAcquireFailureOutcome(capturedError, { id: "run-1", companyId: "company-1" }),
      ).toBe("timeout");
      expect(
        classifyEnvironmentAcquireFailureOutcome(capturedError, { id: "other-run", companyId: "company-1" }),
      ).toBe("failed");

      const deadlineErr = Object.assign(new Error("deadline"), { code: "ETIMEDOUT" });
      expect(
        classifyEnvironmentAcquireFailureOutcome(
          new JsonRpcCallError({
            code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
            message: "failed",
            data: environmentAcquireErrorData(deadlineErr),
          }),
        ),
      ).toBe("timeout");

      const gatewayTimeoutErr = Object.assign(new Error("gateway timeout"), { status: 504 });
      expect(
        classifyEnvironmentAcquireFailureOutcome(
          new JsonRpcCallError({
            code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
            message: "failed",
            data: environmentAcquireErrorData(gatewayTimeoutErr),
          }),
        ),
      ).toBe("timeout");

      expect(
        classifyEnvironmentAcquireFailureOutcome(
          new EnvironmentProviderUnavailableError({
            environmentName: "K8s",
            driver: "sandbox",
            evidence: { acquisitionTimedOut: true },
            cause: null,
          }),
        ),
      ).toBe("timeout");

      expect(
        classifyEnvironmentAcquireFailureOutcome(
          new JsonRpcCallError({
            code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
            message: "Sandbox paperclip-t1/sbx-123 did not reach Ready phase within 300000ms",
          }),
        ),
      ).toBe("timeout");

      const aggregateWithTimeout = new AggregateError(
        [Object.assign(new Error("pod start failed"), { name: "SandboxCrTimeoutError" }), new Error("cleanup failed")],
        "Sandbox acquisition and cleanup failed",
      );
      expect(classifyEnvironmentAcquireFailureOutcome(aggregateWithTimeout)).toBe("timeout");
    });

    it("classifies non-timeout failures as failed and handles cyclic causes safely", () => {
      expect(
        classifyEnvironmentAcquireFailureOutcome(
          new EnvironmentProviderUnavailableError({
            environmentName: "K8s",
            driver: "sandbox",
            evidence: { httpStatus: 503 },
            cause: null,
          }),
        ),
      ).toBe("failed");

      expect(
        classifyEnvironmentAcquireFailureOutcome(
          new JsonRpcCallError({
            code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
            message: "Invalid timeoutMs value",
          }),
        ),
      ).toBe("failed");

      const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      expect(classifyEnvironmentAcquireFailureOutcome(refused)).toBe("failed");

      const cyclicA: Record<string, unknown> = { message: "boom" };
      const cyclicB: Record<string, unknown> = { message: "inner", cause: cyclicA };
      cyclicA.cause = cyclicB;
      expect(classifyEnvironmentAcquireFailureOutcome(cyclicA)).toBe("failed");
    });
  });

  describe("histogram recording and environmentRuntimeService instrumentation", () => {
    it("ignores non-finite durations and clamps negative durations to zero", async () => {
      const registry = createProcessMetricsRegistry();
      recordEnvironmentAcquireDuration("kubernetes", "succeeded", Number.NaN);
      recordEnvironmentAcquireDuration("kubernetes", "succeeded", Number.POSITIVE_INFINITY);
      expect(await registry.metrics()).not.toMatch(/^paperclip_environment_acquire_duration_seconds_count\{/m);

      recordEnvironmentAcquireDuration("kubernetes", "succeeded", -1);
      const rendered = await registry.metrics();
      expect(rendered).toContain('paperclip_environment_acquire_duration_seconds_count{provider="kubernetes",outcome="succeeded"} 1');
      expect(rendered).toContain('paperclip_environment_acquire_duration_seconds_sum{provider="kubernetes",outcome="succeeded"} 0');
    });

    it("records succeeded, timeout, and failed attempts through environmentRuntimeService.acquireRunLease without altering errors", async () => {
      let hrtimeCalls = 0;
      const ticksNs = [
        1_000_000_000n, 13_500_000_000n, // 12.5s succeeded
        20_000_000_000n, 325_000_000_000n, // 305s timeout
        400_000_000_000n, 402_000_000_000n, // 2s failed
      ];
      const hrtimeSpy = vi.spyOn(process.hrtime, "bigint").mockImplementation(() => ticksNs[hrtimeCalls++] ?? 0n);

      const timeoutError = new JsonRpcCallError({
        code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
        message: "RPC call environmentAcquireLease timed out",
      });
      const failureError = Object.assign(new Error("connect ECONNREFUSED 10.96.0.1:443"), {
        code: "ECONNREFUSED",
      });

      const acquireRunLease = vi
        .fn()
        .mockResolvedValueOnce(makeLease())
        .mockRejectedValueOnce(timeoutError)
        .mockRejectedValueOnce(failureError);

      const driver: EnvironmentRuntimeDriver = {
        driver: "sandbox",
        acquireRunLease,
        releaseRunLease: vi.fn(),
        resolveCapabilities: vi.fn(async () => classifyEnvironmentCapabilities({})),
      };

      const runtime = environmentRuntimeService({} as Db, { drivers: [driver] });
      const registry = createProcessMetricsRegistry();

      try {
        const k8sEnv = makeEnvironment({
          id: "env-secret-id",
          name: "Private Tenant Cluster",
          driver: "sandbox",
          config: { provider: "kubernetes", reuseLease: false },
        });

        const record = await runtime.acquireRunLease({
          companyId: "company-secret-id",
          environment: k8sEnv,
          issueId: "issue-secret-id",
          agentId: "agent-secret-id",
          heartbeatRunId: "run-secret-id",
          persistedExecutionWorkspace: null,
        });
        expect(record.lease.id).toBe("lease-1");

        await expect(
          runtime.acquireRunLease({
            companyId: "company-secret-id",
            environment: k8sEnv,
            issueId: "issue-secret-id",
            agentId: "agent-secret-id",
            heartbeatRunId: "run-secret-id",
            persistedExecutionWorkspace: null,
          }),
        ).rejects.toBe(timeoutError);

        const unknownProviderEnv = makeEnvironment({
          driver: "sandbox",
          config: { provider: "acme-custom-secret-provider", reuseLease: false },
        });
        await expect(
          runtime.acquireRunLease({
            companyId: "company-secret-id",
            environment: unknownProviderEnv,
            issueId: null,
            agentId: null,
            heartbeatRunId: "run-secret-id",
            persistedExecutionWorkspace: null,
          }),
        ).rejects.toBe(failureError);

        // Inactive environment fails validation before invoking driver; no sample recorded.
        await expect(
          runtime.acquireRunLease({
            companyId: "company-secret-id",
            environment: makeEnvironment({ status: "archived" }),
            issueId: null,
            agentId: null,
            heartbeatRunId: "run-secret-id",
            persistedExecutionWorkspace: null,
          }),
        ).rejects.toThrow(/is not active/);
      } finally {
        hrtimeSpy.mockRestore();
      }

      const text = await registry.metrics();
      expect(text).toContain("# TYPE paperclip_environment_acquire_duration_seconds histogram");
      expect(text).toContain('paperclip_environment_acquire_duration_seconds_count{provider="kubernetes",outcome="succeeded"} 1');
      expect(text).toContain('paperclip_environment_acquire_duration_seconds_sum{provider="kubernetes",outcome="succeeded"} 12.5');
      expect(text).toContain('paperclip_environment_acquire_duration_seconds_bucket{le="10",provider="kubernetes",outcome="succeeded"} 0');
      expect(text).toContain('paperclip_environment_acquire_duration_seconds_bucket{le="15",provider="kubernetes",outcome="succeeded"} 1');

      expect(text).toContain('paperclip_environment_acquire_duration_seconds_count{provider="kubernetes",outcome="timeout"} 1');
      expect(text).toContain('paperclip_environment_acquire_duration_seconds_sum{provider="kubernetes",outcome="timeout"} 305');
      expect(text).toContain('paperclip_environment_acquire_duration_seconds_bucket{le="300",provider="kubernetes",outcome="timeout"} 0');
      expect(text).toContain('paperclip_environment_acquire_duration_seconds_bucket{le="+Inf",provider="kubernetes",outcome="timeout"} 1');

      expect(text).toContain('paperclip_environment_acquire_duration_seconds_count{provider="other",outcome="failed"} 1');
      expect(text).toContain('paperclip_environment_acquire_duration_seconds_sum{provider="other",outcome="failed"} 2');
      expect(text).toContain('paperclip_environment_acquire_duration_seconds_bucket{le="2",provider="other",outcome="failed"} 1');

      // Ensure all configured buckets are exported and no PII/IDs leak into metrics.
      for (const bound of ENVIRONMENT_ACQUIRE_DURATION_BUCKETS) {
        expect(text).toContain(`paperclip_environment_acquire_duration_seconds_bucket{le="${bound}",provider="kubernetes",outcome="succeeded"}`);
      }
      for (const secret of [
        "company-secret-id",
        "env-secret-id",
        "Private Tenant Cluster",
        "issue-secret-id",
        "agent-secret-id",
        "run-secret-id",
        "acme-custom-secret-provider",
      ]) {
        expect(text).not.toContain(secret);
      }
    });
  });
});

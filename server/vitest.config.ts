import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { serverVitestMaxWorkers } from "./scripts/vitest-max-workers.mjs";

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@paperclipai\/paperclip-runner\/live$/,
        replacement: fileURLToPath(
          new URL("../packages/paperclip-runner/src/live/index.ts", import.meta.url),
        ),
      },
      {
        find: /^@paperclipai\/paperclip-runner$/,
        replacement: fileURLToPath(
          new URL("../packages/paperclip-runner/src/index.ts", import.meta.url),
        ),
      },
    ],
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "scripts/**/*.test.mjs"],
    // Each server suite boots + tears down its own embedded Postgres in
    // beforeAll/afterAll. Under the loaded serial shard (maxWorkers=1) the
    // graceful shutdown can occasionally cross vitest's default 10s hookTimeout,
    // producing flaky "Hook timed out in 10000ms" afterAll failures on CI. Give
    // the boot/teardown hooks generous headroom; 30s is far above the observed
    // worst-case teardown yet still catches a genuinely hung hook. teardownTimeout
    // mirrors it for the same reason. Nightly test-full lanes share one node,
    // where a beforeAll that reloads the route graph (vi.resetModules() plus
    // dynamic imports) crosses 30s cold; the lane runner raises it there through
    // PAPERCLIP_VITEST_HOOK_TIMEOUT_MS, because vitest does not retry hooks.
    hookTimeout: Number(process.env.PAPERCLIP_VITEST_HOOK_TIMEOUT_MS) || 30000,
    teardownTimeout: 30000,
    // The route/authz suites import very large modules (for example
    // src/routes/issues.ts and its dependency graph). The first test in each
    // file can pay the one-time Vite transform cost inside its own timeout
    // budget. Under file-parallel CI shards (up to 5 workers sharing Vite's
    // transform server on 8-core runners, with --retry=0 on Cloud Readiness),
    // simultaneous cold transforms regularly cross 15s and fail the first test,
    // which also lets fire-and-forget wakes leak into the next test. Match
    // hookTimeout/teardownTimeout at 30s so cold module loading never flakes
    // while genuinely hung tests still fail well inside the 20 minute job limit.
    // Nightly test-full lanes share one node, where a real-database test that
    // takes ~5s idle (heartbeat-stale-queue-invalidation's serialized issue
    // claims) can cross 30s; the lane runner raises it there through
    // PAPERCLIP_VITEST_TEST_TIMEOUT_MS, like the hook timeout above.
    testTimeout: Number(process.env.PAPERCLIP_VITEST_TEST_TIMEOUT_MS) || 30000,
    // Server suites transitively import ~1,800 workspace TypeScript modules.
    // Persisting transformed modules across runs avoids re-transforming the
    // server graph on every invocation while preserving full fork isolation.
    // Set PAPERCLIP_VITEST_FS_MODULE_CACHE=0 (or pass --no-fsModuleCache) to disable.
    fsModuleCache: process.env.PAPERCLIP_VITEST_FS_MODULE_CACHE !== "0",
    isolate: true,
    maxConcurrency: 1,
    // Serial by default; CI's serialized shards also pass --maxWorkers=1.
    // Agent sandboxes set PAPERCLIP_VITEST_MAX_WORKERS=auto (CPUs - 1, min 1)
    // to run files in parallel: each file boots its own embedded Postgres, so
    // files do not share a database. Tests inside a file stay sequential.
    maxWorkers: serverVitestMaxWorkers(),
    pool: "forks",
    // Server suites share process state and one embedded Postgres instance,
    // so tests inside a file must run one at a time. Do not set
    // sequence.concurrent to true.
    sequence: {
      concurrent: false,
      hooks: "list",
    },
    globalSetup: ["./src/__tests__/global-setup-isolated-test-homes.ts"],
    setupFiles: ["./src/__tests__/setup-supertest.ts"],
  },
});

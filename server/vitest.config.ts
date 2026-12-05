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
    // mirrors it for the same reason.
    hookTimeout: 30000,
    teardownTimeout: 30000,
    // The route/authz suites import very large modules (for example
    // src/routes/issues.ts and its dependency graph). The first test in each
    // file pays the one-time transform cost inside its own timeout budget. On
    // the loaded serial shard (maxWorkers=1) that cost can cross vitest's
    // default 5s testTimeout and fail the first test, which also lets its
    // fire-and-forget wake leak into the next test. Give each test generous
    // headroom; 15s is far above the observed module-load cost yet still
    // catches a genuinely hung test well inside the 20 minute job limit.
    testTimeout: 15000,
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
    setupFiles: ["./src/__tests__/setup-supertest.ts"],
  },
});

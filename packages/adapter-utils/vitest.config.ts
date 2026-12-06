import { defineConfig } from "vitest/config";

// Fork-owned (APP-1766). The first test in a file pays the cold Vite transform
// of its imports inside its own timeout; sandbox-managed-runtime's first case
// lazily imports server-utils, which takes 3-15s on a loaded CI node, past
// vitest's 5s default even with one retry. Same 30s budget server uses.
export default defineConfig({
  test: {
    testTimeout: 30_000,
  },
});

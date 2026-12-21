import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    fsModuleCache: process.env.PAPERCLIP_VITEST_FS_MODULE_CACHE !== "0",
    hookTimeout: 30_000,
    teardownTimeout: 30_000,
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
  },
});

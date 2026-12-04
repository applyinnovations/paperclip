# Turn off PostgreSQL JIT for Paperclip's database sessions

- Branch: `APP-2256-get-api-companies-id-issues-default-page-and-get-api-issues-id-take-9-10-s-on-the-grown-paperclip-db` ([#271](https://github.com/applyinnovations/paperclip/pull/271))
- Upstream status: Not yet offered; generic upstream candidate (any deployment on a PostgreSQL build with LLVM JIT is affected)
- Disposition: keep-minimal

The issue list and detail queries are wide, with many correlated sub-queries, so their planner cost passes PostgreSQL's `jit_above_cost`, `jit_inline_above_cost` and `jit_optimize_above_cost` even on a few thousand rows, and a server built with LLVM (such as the CloudNativePG image) compiles each one on every call. On a 3,400-issue fixture against PostgreSQL 18 with JIT, `GET /api/companies/:id/issues?limit=5` took 5.2 s with `jit=on` and 0.4 s with `jit=off`. `createDb` in `packages/db/src/client.ts` now sends `jit=off` as a startup parameter on its pools (`DEFAULT_DATABASE_JIT`); `DATABASE_JIT=true` sends `jit=on` instead. The option goes through the existing `databaseClientOptionsFromEnv` / `resolveDatabaseClientOptions` path, so the change is one option field, one env read and one startup parameter. Drop this record if upstream sets `jit` itself or documents turning it off on the server.

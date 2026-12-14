# Allow issue retries through the sandbox callback bridge

- Branch: `APP-6629-allow-post-api-issues-id-retry-in-sandbox-callback-bridge-allowlist`
- Upstream status: Not submitted
- Disposition: keep-minimal

The default callback allowlist in `packages/adapter-utils/src/sandbox-callback-bridge.ts`
admits `POST /api/issues/:id/retry` so the server can check the caller's retry
authority. The bridge tests cover the exact route and keep administrative,
accounting and agent lifecycle retries blocked. Drop the patch when upstream
admits the same method and path.

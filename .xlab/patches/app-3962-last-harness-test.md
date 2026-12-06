# Persist the last lifecycle harness test and expose it read-only at GET /api/agents/:id/lifecycle

- Branch: `feat/APP-3962-last-harness-test`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

Verifiers could not independently check an agent's execution (harness) test. No route returned the last test result, and the only test path, `POST /api/companies/:companyId/adapters/:type/test-environment`, needs configure-agent rights, runs with credentials and starts a sandbox. Granting it would be a permission change; verifiers only need read-only evidence (APP-3962, parent APP-3956).

`agentHarnessVerificationService.verify` now records a secret-free summary on the lifecycle operation (`lifecycleOperation.lastHarnessTest`) on pass and on fail: `testedAt`, `status`, `passed`, each check's `code`, `level` and fixed `message` (never `detail` or `hint`), the mapped `failureCode`, the runner (kind, environment, immutable image ref and digest), the operation id, lifecycle version and attempts. The write is fenced by lifecycle version and is best effort. Lifecycle transitions carry the summary into the next operation, so it stays readable once the agent is ready.

`GET /api/agents/:id/lifecycle` returns `{ agentId, companyId, lifecycleState, lifecycleVersion, lifecycleError, operation, lastHarnessTest }` with the authority of `GET /api/agents/:id` (company access plus `agent:read`). `operation` is a projection without the lease holder, lease owner or responsible user. The sandbox callback bridge admits it as GET only; `POST …/lifecycle/retry` and `test-environment` stay outside the bridge.

## Where it lives

- No migration: the summary lives in the existing `agents.lifecycle_operation` jsonb (fork-guard forbids fork migrations).
- New files: `server/src/services/agent-lifecycle-view.ts` (the read projection), `server/src/__tests__/agent-last-harness-test.test.ts`, `packages/adapter-utils/src/sandbox-callback-bridge-lifecycle-route.test.ts`.
- Inline: types in `packages/shared/src/types/agent-lifecycle.ts` (+ index export); summary helpers and two record calls in `server/src/services/agent-harness-verification.ts`; one carry-forward line in `server/src/modules/agent-lifecycle/adapters/postgres.ts`; one route block in `server/src/routes/agents.ts`; one OpenAPI entry; one allowlist line in `packages/adapter-utils/src/sandbox-callback-bridge.ts`.

Generic: offer it upstream after merge and switch to `upstream-pr` with the link. Drop this record (`drop-on-upstream`) if upstream ships an equivalent read-only lifecycle/test-evidence route.

# Persist the last lifecycle harness test and expose it read-only at GET /api/agents/:id/lifecycle

- Branch: `feat/APP-3962-last-harness-test` ([#328](https://github.com/applyinnovations/paperclip/pull/328)), `fix/APP-3962-public-harness-test-summary`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

Verifiers could not independently check an agent's execution (harness) test. No route returned the last test result, and the only test path, `POST /api/companies/:companyId/adapters/:type/test-environment`, needs configure-agent rights, runs with credentials and starts a sandbox. Granting it would be a permission change; verifiers only need read-only evidence (APP-3962, parent APP-3956).

`agentHarnessVerificationService.verify` now records a secret-free summary on the lifecycle operation (`lifecycleOperation.lastHarnessTest`) on pass and on fail: `testedAt`, `status`, `passed`, each check's validated identifier `code`, `level`, and a fixed public summary `message` selected strictly by check code (with a safe level-based fallback for unknown codes; raw adapter `message`, `detail`, and `hint` strings are never copied because adapters can interpolate resolved URLs with userinfo/query credentials or raw `Error.message` text), the mapped `failureCode`, the runner (kind, environment, immutable image ref and digest), the operation id, lifecycle version and attempts. The write is fenced by lifecycle version and is best effort. Lifecycle transitions carry the summary into the next operation, so it stays readable once the agent is ready.

`GET /api/agents/:id/lifecycle` returns `{ agentId, companyId, lifecycleState, lifecycleVersion, lifecycleError, operation, lastHarnessTest }` with the authority of `GET /api/agents/:id` (company access plus `agent:read`). `operation` is a projection without the lease holder, lease owner or responsible user, and `presentAgentLifecycle` re-projects `lastHarnessTest` through `sanitizeHarnessTestSummary` at read time so even legacy stored rows cannot expose raw adapter text. The sandbox callback bridge admits it as GET only; `POST …/lifecycle/retry` and `test-environment` stay outside the bridge.

## Where it lives

- No migration: the summary lives in the existing `agents.lifecycle_operation` jsonb (fork-guard forbids fork migrations).
- New owning seam files (all summary, sanitization, persistence, and read-projection logic):
  - `server/src/services/agent-harness-test-summary.ts`: fixed public check summary lookup (`publicHarnessTestCheckMessage`), check/summary sanitization (`sanitizeHarnessTestCheck`, `sanitizeHarnessTestSummary`, `summarizeHarnessTest`), immutable image identity parsing (`harnessRunnerImageIdentity`), failure-code mapping helper (`harnessTestFailureCode`), and version-fenced persistence (`recordLastHarnessTest`).
  - `server/src/services/agent-lifecycle-view.ts`: read-only `presentAgentLifecycle` projection with read-time `sanitizeHarnessTestSummary` defense in depth.
  - Tests: `server/src/__tests__/agent-last-harness-test.test.ts` (including credential-URL and raw-error canary regression tests for stored JSON, GET output, and legacy rows) and `packages/adapter-utils/src/sandbox-callback-bridge-lifecycle-route.test.ts`.
- Unavoidable thin inline hooks (`keep-minimal` justification):
  - `packages/shared/src/types/agent-lifecycle.ts` (+ index export): shared contract types (`AgentHarnessTestCheckSummary`, `AgentHarnessTestRunner`, `AgentHarnessTestSummary`, `AgentLifecycleOperationView`, `AgentLifecycleView`) used across server and shared contracts; cannot live outside `@paperclipai/shared` without duplicating types.
  - `server/src/services/agent-harness-verification.ts`: thin import/call sites around the single `verify()` seam (and one-line `harnessRunnerImageIdentity` re-export for `provider-artifact-wait.ts`), because `verify()` owns the live adapter test result, resolved runner image, and lifecycle version fence; all summary/persistence logic lives in `agent-harness-test-summary.ts`.
  - `server/src/modules/agent-lifecycle/adapters/postgres.ts`: one carry-forward line inside the atomic lifecycle state transition transaction so `lastHarnessTest` survives the transition into `ready` without a separate write or race.
  - `server/src/routes/agents.ts` and `server/src/routes/openapi.ts`: one route block (`GET /agents/:id/lifecycle`) calling `presentAgentLifecycle` using the router's private access helpers (`getAccessibleResource`, `assertAgentReadAllowed`, `resolveAgentSelfTrustPreset`), plus its OpenAPI entry.
  - `packages/adapter-utils/src/sandbox-callback-bridge.ts`: one allowlist entry in `DEFAULT_SANDBOX_CALLBACK_BRIDGE_ROUTE_ALLOWLIST`, which is defined as a static array in that file.

Generic: offer it upstream after merge and switch to `upstream-pr` with the link. Drop this record (`drop-on-upstream`) if upstream ships an equivalent read-only lifecycle/test-evidence route.

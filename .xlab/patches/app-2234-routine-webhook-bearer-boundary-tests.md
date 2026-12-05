# Regression tests for the routine webhook bearer credential boundary

- Branch: `APP-2234-regression-tests-routine-webhook-bearer-rejects-missing-header-cross-trigger-secrets-and-ordinary-api-use` ([#247](https://github.com/applyinnovations/paperclip/pull/247))
- Upstream status: Not yet offered; the tests are generic and are an upstream candidate
- Disposition: keep-minimal

Tests only; no production code changes. Security Watch required tests for the routine webhook credential boundary (APP-2231). Before this, the boundary was backed only by source review and one manual live check (APP-2225). Three cases were added:

1. A `bearer` trigger fired with no `Authorization` header, or with an empty `Bearer`, returns 401 and creates no routine run or issue.
2. Trigger A's bearer secret on trigger B's fire URL, and B's secret on A's URL, return 401 and create no run. The existing HMAC cross-trigger test does not cover bearer mode.
3. A routine webhook secret sent as `Authorization: Bearer` to `GET /api/agents/me`, `GET /api/companies/{id}/issues` and `GET /api/routines/{id}` returns 401 through the real `actorMiddleware`.

## Where it lives

- `server/src/__tests__/routines-e2e.test.ts`: one contiguous appended block inside the existing `describeEmbeddedPostgres("routine routes end-to-end")` suite (two local helpers, `createWebhookIngressApp` and `createBearerWebhookRoutine`, and three `it` cases). No existing upstream line is changed.

## Why it edits an upstream test file

The cases need that suite's private fixture: the embedded Postgres database and its table cleanup order, the `registerRoutineServiceMock` heartbeat stub, the `beforeEach` module mock resets, the `seedFixture` company/agent/project seeding and the `createApp` board app. None of these are exported. A separate test file would have to copy about 200 lines of that fixture, and the copy would drift whenever upstream changes the routine schema or the mocks. The issue (APP-2234) also asked for this file. The appended block is self-contained, so a merge conflict can only come from upstream editing the same lines directly after the existing webhook trigger test.

Drop this record and the block if upstream adds equivalent bearer missing-header, cross-trigger and not-an-API-credential tests. If upstream exports the routine e2e fixture, move the block to its own file.

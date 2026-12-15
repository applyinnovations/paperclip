# Bridge blocker reads, 404 for non-UUID approval IDs, opt-in `includeExecutionPolicy` on issue lists

- Branch: `APP-6783-sandbox-bridge-allowlist-approvals-404-include-execution-policy`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

Three small read-path fixes so a sandboxed agent can see blocker links and pending stage approvals:

- The sandbox callback bridge route allowlist (queue and HTTP/2) now forwards `GET /api/issues/:id/diagnostics/blockers`, `GET /api/issues/:id/diagnostics/subtree` and `GET /api/issues/:id/dependencies`. These controllers already check issue read authority and filter linked issues to those the caller may read. `POST /api/issues/:id/dependencies`, approval decisions and `/api/companies/:id/attention` stay denied.
- An approval ID that is not UUID-shaped (for example `GET /api/approvals/pending`) or an `issue-stage:<issueId>:<stageId>` ID whose issue ID is not UUID-shaped now returns `404 { error: "Approval not found" }` instead of a 500 from a Postgres `uuid` cast (22P02). The route param handler checks first. `approvalService.getById` and `getPendingExecutionStageApproval` also return early. Every `canActorReadApproval` caller is already guarded before it. The check is the 8-4-4-4-12 hex shape Postgres accepts (`server/src/lib/uuid-shape.ts`); the shared `isUuidLike` also requires an RFC 4122 version and variant, which valid stored IDs need not have.
- `GET /api/companies/:companyId/issues?includeExecutionPolicy=true` (or `1`) selects `executionPolicy` and `executionState` from the issue row and keeps them in the full, `rows`, `compact` and `index` views. Without the flag the output is unchanged (`null` in the full view, absent in compact views). The flag is part of the list request key, and read scoping is unchanged.

## Runner capability records

The approval and blocker guidance shifted the line numbers in
`skills/paperclip/references/api-reference.md`. Refresh the generated Runner
contract, skill inventory and their documentation together so the build
can verify each heading against the guide. The headings and their
permissions stay the same.

# Operator-configured read-only viewer-context inbox audit API (`PAPERCLIP_VIEWER_AUDIT_GRANTS_FILE`, `/api/viewer-audit/companies/:targetCompanyId/...`)

- Branch: `APP-5660-build-operator-configured-read-only-viewer-context-inbox-audit-api`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal
- Review-by: 2027-03-16
- Why-not-Layer-0: Needs direct server-side reuse of internal inbox, badge, navigation, and comment SQL predicates (`readInboxMine`, `sidebarBadgeService`, `listPendingExecutionStageApprovalIssueIds`, `listIssueSummaries`, `listIssueNavigationState`, `issueReadSqlCondition`, `approvalReadSqlCondition`, `humanAuthoredCommentCondition`, `commentMentionsUserCondition`, `agentOwnedIssueForUserCondition`), active run-JWT validation against `heartbeat_runs`, and a GET-only entry in `DEFAULT_SANDBOX_CALLBACK_BRIDGE_ROUTE_ALLOWLIST` in `@paperclipai/adapter-utils`. Plugins and deployment config cannot reach those server-internal read predicates or extend the sandbox callback bridge allowlist.

Adds a generic, off-by-default, strictly `GET`-only operator-configured viewer-context audit API following the file-backed grant pattern of `PAPERCLIP_RUN_MCP_SERVERS_FILE` and `PAPERCLIP_SERVER_METRICS`, so a sandboxed verifier agent run can verify live inbox, sidebar-badge deduplication, navigation flags, and issue comment/action state for an explicit board viewer across explicitly granted target companies without ever holding board credentials or write-capable tokens.

## Where it lives

- `server/src/services/viewer-audit.ts` (new): strict JSON schema validation, startup fail-closed check (`checkViewerAuditGrantsConfigAtStartup`), `stat`-backed reloadable grant source (`createViewerAuditGrantsSource`), and grant matching (`viewerAuditGrantsAllow`).
- `server/src/routes/viewer-audit.ts` (new): strictly `GET`-only routes under `/api/viewer-audit/companies/:targetCompanyId/...` (`inbox/mine`, `sidebar-badges`, `issues/summaries`, `issues`, `issues/:issueId/observation`), re-verifying the active run JWT, configured grant, and active human target-company membership on every request.
- `server/src/index.ts`, `server/src/app.ts`, `server/src/routes/openapi.ts`, `server/src/__tests__/openapi-routes.test.ts`: startup check, route mount, and OpenAPI registration.
- `server/src/routes/issues.ts`, `server/src/routes/sidebar-badges.ts`: export existing read helpers (`toCompactIssue`, `listSuccessfulRunHandoffStates`, `buildDismissedAtByKey`) so the audit routes reuse exact production projections without duplication.
- `packages/adapter-utils/src/sandbox-callback-bridge.ts`: single `GET`-only allowlist rule for `/api/viewer-audit/companies/[^/]+/(?:inbox/mine|sidebar-badges|issues(?:/summaries|/[^/]+/observation)?)$`.
- `rules/company-scope-exceptions.mdc`: documents this off-by-default, operator-gated, read-only exception.
- Tests: `server/src/__tests__/viewer-audit.test.ts` and allowlist cases in `packages/adapter-utils/src/sandbox-callback-bridge.test.ts`.

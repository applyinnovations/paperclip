# Read-only privacy-preserving `blocker_attention` projection for agents

- Branch: `APP-5186-build-expose-read-only-privacy-preserving-blocker_attention-projection-for-agents`
- Upstream status: Fork-only diagnostic projection for agent/verifier release evidence
- Disposition: keep-minimal — thin read-only projection backed by shared `attentionService` terminal-blocker helper; no schema or DB migrations

Extracts the terminal-blocker `blocker_attention` evaluation and provider-limit hold suppression in `server/src/services/attention.ts` into a shared helper used by both `attentionService.list()` and a new read-only `attentionService(db).blockerProjection()` method, exposed at `GET /api/companies/:companyId/attention/blocker-projection` for board and same-company agent callers (rejecting task bridge keys, filtering via `issueReadSqlCondition`, and omitting titles/descriptions/prompts/comments/user PII). Keeps `/api/companies/:companyId/attention` and all other `/attention*` routes board-only, adds `GET /api/companies/{companyId}/attention` to the OpenAPI board-only set, and admits only `GET /api/companies/:companyId/attention/blocker-projection` through the sandbox callback bridge allowlist.

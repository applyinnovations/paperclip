# Company import updates existing agents' AGENTS.md through canonical instruction revisions

- Branch: `APP-937-build-company-import-must-update-existing-agents-agents-md-via-canonical-revisions` ([#158](https://github.com/applyinnovations/paperclip/pull/158))
- Upstream status: Not yet offered; generic upstream bug fix (upstream's own revision service refuses the import's write), to be offered as one PR
- Disposition: upstream-pr

Re-importing a company with `collisionStrategy: "replace"` over agents whose AGENTS.md is versioned hit `INSTRUCTION_REVISION_REQUIRED` from `materializeManagedBundle`. The import caught the error, logged a warning and still reported the agent as `updated`, so changed bootstrap instructions never went live (APP-682). The agent update had also already replaced the adapter config with the package's, which has no instructions binding, so the agent was left unbound.

The import now keeps the existing managed binding. When the entry is versioned, it commits the incoming AGENTS.md as a new revision on the current head, attributed to the importing actor (identical content commits nothing), and writes only the supporting files that differ. Unsafe cases are reported as `action: "skipped"` with the reason: an unsettled local working copy, a concurrent head change, a missing actor or permission, or a custom entry file. Unversioned bundles are replaced as before. No schema change.

## Footprint

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/company-import-instructions.ts` | new file | All of the logic: binding carry-over, unversioned replace, the canonical revision fallback and the skip outcome (`importUpdatedAgentInstructions`) |
| `server/src/services/company-portability.ts` | upstream, `keep-minimal` | One appended import line; one optional `instructionActor` field on `ImportBehaviorOptions`; upstream's 8-line `materializeManagedBundle` try/catch in the agent-update branch replaced by one seam call; one `...outcome` spread line in that agent's result. The call has to sit where upstream materializes, after the agent update and before the permission grants |
| `server/src/routes/companies.ts` | upstream, `keep-minimal` | One `instructionActor: req.actor` line on the board import route. The revision service authorizes the request's own actor (session, cloud-tenant admin flag), which only the route has. The agent-safe route is unchanged because it refuses `replace`, so it never updates an existing agent |
| `server/src/__tests__/company-portability-routes.test.ts` | upstream test, `keep-minimal` | Four board-route assertions compare `importBundle`'s options exactly, so they gain the `instructionActor` key. Nothing else changes |
| `server/src/__tests__/company-import-instructions.test.ts` | new test file | Embedded-Postgres tests: revision commit, identical-content no-op, concurrent head change, unsettled working copy, and the import step's binding carry-over, skip outcome and unversioned replace |

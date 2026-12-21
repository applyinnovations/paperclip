# Company-less plugin host calls succeed outside a host-issued invocation

- Branch: `APP-3729-fix-production-plugin-invocation-scope-failures-after-d2d37532-promotion` ([#307](https://github.com/applyinnovations/paperclip/pull/307))
- Upstream status: Not yet offered; generic bug fix in upstream #22973, upstream candidate
- Disposition: upstream-pr — nothing here is xlab-specific: any install whose plugin runs a scheduled job or background loop beside an event delivery loses that job's company-less calls. The logic and its tests sit in new files; upstream's `plugin-worker-manager.ts` gains one import and one condition at its refusal site

Upstream #22973 (carried in checkpoint `d2d37532`) made `dispatchWorkerRequest` refuse every worker→host call whose invocation scope is missing or unknown. Before it, only calls that act on company data were refused: the SDK gate (`requireInvocationCompanyScope`, `resolveRequiredCompanyId` in `host-client-factory.ts`) checks `invalidInvocationScope` only when the call names a company or takes its company from the scope. `contextForWorkerMessage` marks any un-echoed call as invalid while any invocation is in flight. As a result, a scheduled job or background loop that ran beside an event delivery lost every `http.fetch`, `metrics.write`, instance-scoped `state.get`, `githubApp.verifyWebhook` and `githubApp.recordPushEvidence` call. In production after the promotion, the GitHub plugin's scheduled jobs failed with `-32005` (about 1.9 denials a second) and its webhooks returned 502 (APP-3729).

The host-level refusal now applies only to calls that act on company data: `companies.list`, any call that names a company (`companyId`, `scopeKind: "company"`, an `events.subscribe` filter), and the methods that take their company from the scope (every SDK `resolveRequiredCompanyId` caller). This keeps #22973's agent-origin binding: during an agent's invocation, an un-echoed company call is still refused. A company-less call carries no company or agent authority, so it runs with no interaction origin, as it did before #22973.

**Placement.** The classifier and its method list are in a new module, `server/src/services/plugin-invocation-company-calls.ts`. In upstream's `plugin-worker-manager.ts`, the `dispatchWorkerRequest` refusal changes from `if (context.invalidInvocationScope)` to `if (context.invalidInvocationScope && requiresCompanyContext(method, request.params))`, plus the import. That condition can't move out: the refusal is inside upstream's dispatcher, which has no hook for it, and a plugin can't change how the host authorizes its own calls. Tests are in a new file, `server/src/__tests__/plugin-invocation-company-calls.test.ts`, so no upstream test file is edited. That file:

- checks the method list against the SDK's `resolveRequiredCompanyId` callers, so a new scope-derived method fails the test until it is listed;
- drives a real worker through `getData` and `executeTool` invocations, with the invocation id omitted and then unknown.

Offer upstream as the module, the call and the test file. Drop this record when an upstream intake carries an equivalent fix.

## Checkpoint `83655e086ff5` review (APP-5370)

Assessed against upstream `#17797` (`66b97fb490`) and `#23169` (`25fe88dbd`). `#17797` stops SDK timers from stamping dead invocation IDs and explicitly leaves the host-side `activeInvocations.size > 0` refusal on un-echoed company-less calls open (upstream `#15765`, `#8633`, `#9310`). `#23169` scopes MCP tool-gateway `projectId` authorization in `tool-gateway`/`tool-access.ts`, which is orthogonal to `plugin-invocation-company-calls.ts`. Keeping `upstream-pr`; no security replacement.

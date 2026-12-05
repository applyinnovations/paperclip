# Company-less plugin host calls succeed outside a host-issued invocation

- Branch: `APP-3729-fix-production-plugin-invocation-scope-failures-after-d2d37532-promotion` ([#307](https://github.com/applyinnovations/paperclip/pull/307))
- Upstream status: Not yet offered

Upstream #22973 (carried in checkpoint `d2d37532`) made `dispatchWorkerRequest` refuse every worker→host call whose invocation scope is missing or unknown. Before it, only calls that act on company data were refused: the SDK gate (`requireInvocationCompanyScope`, `resolveRequiredCompanyId` in `host-client-factory.ts`) checks `invalidInvocationScope` only when the call names a company or takes its company from the scope. `contextForWorkerMessage` marks any un-echoed call as invalid while any invocation is in flight. As a result, a scheduled job or background loop that ran beside an event delivery lost every `http.fetch`, `metrics.write` and instance-scoped `state.get` call. In production after the promotion, a plugin's scheduled jobs failed with `-32005`, with about 1.9 denials a second (APP-3729).

The host-level refusal now applies only to calls that act on company data: `companies.list`, any call that names a company (`companyId`, `scopeKind: "company"`, an `events.subscribe` filter), and the methods that take their company from the scope. This keeps #22973's agent-origin binding: during an agent's invocation, an un-echoed company call is still refused. A company-less call carries no company or agent authority, so it runs with no interaction origin, as it did before #22973.

Offer upstream with the regression test in `plugin-worker-manager.test.ts`. Drop this record when an upstream intake carries an equivalent fix.

# Verify only the selected provider's part of the remote provider pack

- Branch: `APP-6667-build-scope-remote-provider-pack-startup-probes-to-selected-provider-and-add-non-blocking-diagnostics-paperclip`
- Upstream status: Not yet offered
- Disposition: upstream-pr

Remote provider pack verification ran `<pack>/<opencodeCommand> --version`
and checked every artifact and pinned package for every run. In the
Dec 13–14 provider pack outage a broken `opencode` postinstall placeholder
failed 303 runs across 115 issues, most of them ACPX (Claude) runs that
never invoke OpenCode.

`providerPackVerificationPlan` (`provider-pack-compatibility.ts`) now decides
what one verification checks. A run checks the shared core (manifest, Node,
target, production lock, `dist/` digest) and its own provider's artifacts,
packages and asset tree. Only OpenCode and whole-pack verification (no
provider: build and install checks) run the OpenCode binary. A seal records
the plan it proved, so one provider's seal never satisfies another provider
on the same sandbox. In-place asset supplementation checks the selected
provider's core (`coreOnly`) instead of OpenCode's.

Because a broken unused binary no longer fails runs, an explicit sandbox
environment probe now checks every provider the image's pack declares
without stopping at the first broken one. It logs
`provider_pack.diagnostic_unhealthy`, sets
`paperclip_provider_pack_diagnostic_unhealthy{provider,check}` and returns
`details.providerPackHealth`. The probe's result and platform qualification
do not change. `paperclip_provider_pack_probe_total{scope,provider,outcome,check}`
counts every verification. Every label comes from a closed set.

Seams: the plan and the metrics state live in new files
(`provider-pack-probe-metrics.ts`, `provider-pack-diagnostics.ts`). The edits
to upstream files are limited to the verifier's plan inputs, one
`verifyStagedCore` argument, two span attributes, one metrics registration
line and one best-effort block in `environment-probe.ts`.

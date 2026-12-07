# Agents on Claude or Codex AI connections keep the pod's `GOOGLE_APPLICATION_CREDENTIALS` (APP-724)

- Branch: `APP-724-agent-tool-shells-blank-google_application_credentials-so-sops-new-secret-cannot-reach-kms` ([#126](https://github.com/applyinnovations/paperclip/pull/126))
- Branch (follow-up, APP-1418): `APP-1418-fix-production-codex-tool-shell-still-missing-google-adc-after-app-724-release` ([#192](https://github.com/applyinnovations/paperclip/pull/192))
- Upstream status: Not yet offered; carries pod-specific context
- Disposition: keep-minimal

The managed AI runtime blanked `GOOGLE_APPLICATION_CREDENTIALS` for every harness, so agent tool shells could not use the pod's workload identity (`sops`, `gcloud`, Cloud KMS). `prepareManagedAiRuntime` now leaves it unset for `claude_local` and `codex_local` only, whose managed AI auth can never be Google ADC; every other or future harness keeps the blank. The Codex CLI shell policy (`include_only`) passes that one inherited host key through on local launches when the launch env leaves it unset; a configured value or blank wins. Other AI auth keys and the Gemini/Antigravity scrubs are unchanged. ACPX-engine launches still project it out (follow-up)

## Remote targets (APP-1418)

Production Codex runs on a remote sandbox target, and `codex_local` passes no host env there, so the first fix never listed the key and the pod's workload-identity path was filtered out of the tool shell (Claude does not filter, so it already worked). `codexShellEnvironmentKeys` now takes the `"execution-target"` sentinel in place of a host env for remote launches and lists `GOOGLE_APPLICATION_CREDENTIALS` whenever the launch env leaves it unset, so the target's own value, if any, reaches the shell. A launch-env value, including the `""` blank for Google-provider harnesses, still wins; `keepsAmbientGoogleAdc` is unchanged.

## Where it lives

- `packages/adapter-utils/src/codex-shell-environment.ts`: the ambient-key filter and its parameter type (the sentinel).
- `packages/adapters/codex-local/src/server/execute.ts`: one argument at the existing call site.
- Tests: `codex-shell-environment.test.ts` (remote case) and the APP-724 matrix in `server/src/__tests__/codex-local-execute.test.ts` (sandbox rows).

## Why keep-minimal and not a seam

The seam already exists: APP-724 put the shell allow-list decision in one helper, and this extends that helper's input by one value rather than adding a config switch. Reading the target's env from the host would need a remote probe per run, more fork surface than one literal. Drop with APP-724 when upstream carries an equivalent.

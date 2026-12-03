# Agents on Claude or Codex AI connections keep the pod's `GOOGLE_APPLICATION_CREDENTIALS` (APP-724)

- Branch: `APP-724-agent-tool-shells-blank-google_application_credentials-so-sops-new-secret-cannot-reach-kms` ([#126](https://github.com/applyinnovations/paperclip/pull/126))
- Upstream status: Not yet offered; carries pod-specific context
- Disposition: keep-minimal — it blanks one credential variable in agent tool shells on local runs only; the variable is set by our pod spec, so the change has no meaning upstream, and it must sit where the shell env is built

The managed AI runtime blanked `GOOGLE_APPLICATION_CREDENTIALS` for every harness, so agent tool shells could not use the pod's workload identity (`sops`, `gcloud`, Cloud KMS). `prepareManagedAiRuntime` now leaves it unset for `claude_local` and `codex_local` only, whose managed AI auth can never be Google ADC; every other or future harness keeps the blank. The Codex CLI shell policy (`include_only`) passes that one inherited host key through on local launches when the launch env leaves it unset; a configured value or blank wins. Other AI auth keys and the Gemini/Antigravity scrubs are unchanged. ACPX-engine launches still project it out (follow-up)

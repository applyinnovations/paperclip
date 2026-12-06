# Extra sandbox providers under forced Kubernetes execution (`PAPERCLIP_EXECUTION_ALLOWED_SANDBOX_PROVIDERS`) and self-hosted plugin selection (`PAPERCLIP_PLUGIN_AUTO_INSTALL`)

- Branch: `feat/mac-lanes-sandbox-provider` ([#29](https://github.com/applyinnovations/paperclip/pull/29))
- Upstream status: Not yet offered
- Disposition: keep-minimal — two env flags, off by default, read where upstream refuses non-Kubernetes providers under forced execution; that refusal is in the host, so the allowlist cannot live in the provider plugin

Agents may select a mac-lanes environment (persistent macOS sessions) while Kubernetes stays the default and local/ssh stay refused; the operator selects the image's distribution plugins declaratively because plugin management is hidden on paperclip.xlab.now

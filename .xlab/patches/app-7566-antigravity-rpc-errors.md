# Require evidence before treating an Antigravity RPC failure as a sign-in failure

- Branch: APP-7566-build-narrow-antigravity-acp-32000-auth-classification-and-preserve-sanitized-rpc-error-details-supersedes-app-
- Upstream status: Not yet offered. This applies to the Antigravity CLI runtime and ACPX fallback.
- Disposition: keep-minimal
- Review-by: 2027-03-01
- Why-not-Layer-0: Only the Runner sees the original ACP error before it is mapped to a provider failure. Deployment settings and plugins cannot correct the classification there.

The CLI also uses RPC code -32000 for startup failures. Treating every such failure as a sign-in failure can revoke a shared grant. The ordinary and swarm runtimes classify the response at the connection boundary and keep a bounded, redacted summary of known diagnostic fields. The sidecar fallback uses the same predicate for Antigravity. Other agents retain the ACP default.

Session identity and saved records carry forward unchanged. A resume failure without authentication evidence still reports ANTIGRAVITY_SAVED_STATE_INCOMPATIBLE. Drop the patch when upstream handles both the runtime and fallback paths and preserves safe diagnostics.

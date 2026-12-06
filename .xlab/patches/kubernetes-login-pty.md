# Login PTY for the Kubernetes provider (`supportsLoginPty`)

- Branch: `feat/kubernetes-login-pty` ([#38](https://github.com/applyinnovations/paperclip/pull/38))
- Upstream status: Upstream PR text prepared, not yet offered
- Disposition: upstream-pr — upstream PR text prepared

Per-company Claude (`claude setup-token`) and ChatGPT (`codex login --device-auth`) subscription connections are signed in on a terminal exec in the company's tenant Sandbox pod, never in the server. Honours the login lease deadline (`requestedExpiresAt` → Sandbox `shutdownTime` and attested `expiresAt`); adds per-adapter `loginAllowFqdns` for cilium egress. Builds on the `shutdownTime` from `kubernetes-sandbox-v1beta1.md`

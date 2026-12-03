# Static OIDC sign-in with explicit account linking

- Branch: `feat/configurable-oidc-xlab` ([#7](https://github.com/applyinnovations/paperclip/pull/7)), `fix/oidc-link-return-path` ([#11](https://github.com/applyinnovations/paperclip/pull/11)), `fix/APP-2689-oidc-discovery-retry` ([#259](https://github.com/applyinnovations/paperclip/pull/259))
- Upstream status: Candidate prepared as `feat/static-oidc-upstream`; upstream #3040 and #10411 overlap

Keycloak SSO for paperclip.xlab.now. Replaces the legacy runtime SSO (upstream #3040 plus fixes) with the same identity contract: provider `xlab`, issuer `https://id.xlab.now/realms/xlab`, account key = Keycloak `sub`

A failed discovery no longer stops the server (APP-2689: an issuer outage took the whole control plane down, agent API included, even with `PAPERCLIP_AUTH_DISABLE_PASSWORD_LOGIN=true`). The provider starts unregistered, `/oidc/provider` reports `unavailable`, social sign-in answers 503, and discovery retries in the background (1 s doubling to 30 s) until the provider is registered on the live Better Auth context without a restart. `paperclip_auth_oidc_ready{provider_id}` on the opt-in `/metrics` listener (`app-195-process-metrics.md`) shows the state for alerting.

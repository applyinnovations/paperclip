# Static OIDC sign-in with explicit account linking

- Branch: `feat/configurable-oidc-xlab` ([#7](https://github.com/applyinnovations/paperclip/pull/7)), `fix/oidc-link-return-path` ([#11](https://github.com/applyinnovations/paperclip/pull/11)), `fix/APP-2689-oidc-discovery-retry` ([#259](https://github.com/applyinnovations/paperclip/pull/259))
- Upstream status: Candidate prepared as `feat/static-oidc-upstream`; upstream #3040 and #10411 overlap
- Disposition: keep-minimal

Why it stays and can't move out: sign-in providers live inside Better Auth's in-process plugin list and its startup context. Paperclip plugins run as workers with no hook into authentication, so no plugin seam exists. The code is already kept apart from upstream: it sits in our own files (`server/src/auth/oidc.ts`, `oidc-config.ts`, `oidc-status.ts`, `oidc-discovery-work.ts`, `password-login.ts`, `ui/src/components/OidcSignIn.tsx`). Upstream files only carry the plugin entries in `better-auth.ts`, the retry registration and stop in `index.ts`, one `DELIVERY_QUEUES` entry, and the UI mount. Upstream #3040 is closed unmerged. Upstream #10411 (open) adds a Paperclip ID-specific OIDC provider. If it lands with a configurable issuer, switch this record to `drop-on-upstream` and move our config onto it. That switch needs sign-off from Security Watch and the CTO.

Keycloak SSO for paperclip.xlab.now. Replaces the legacy runtime SSO (upstream #3040 plus fixes) with the same identity contract: provider `xlab`, issuer `https://id.xlab.now/realms/xlab`, account key = Keycloak `sub`

A failed discovery no longer stops the server (APP-2689: an issuer outage took the whole control plane down, agent API included, even with `PAPERCLIP_AUTH_DISABLE_PASSWORD_LOGIN=true`). The provider starts unregistered, `/oidc/provider` reports `unavailable`, social sign-in answers 503, and discovery retries on the shared delivery work coordinator (`oidc-discovery` queue; deadline 1 s doubling to 30 s, paused during idle drain, cancelled on shutdown) until the provider is registered on the live Better Auth context without a restart. `paperclip_auth_oidc_ready{provider_id}` on the opt-in `/metrics` listener (`app-195-process-metrics.md`) shows the state for alerting. Discovery errors carry their cause (APP-2724's `OidcDiscoveryUnavailableError` classification); with password sign-in disabled, only a configuration error (invalid discovery document, issuer mismatch, HTTP 4xx other than 408/429, unresolvable hostname) still stops startup, and an unreachable provider no longer holds startup in the APP-2724 dependency wait.

## Checkpoint `f91e05406d0c` (APP-1766)

Upstream moved to Better Auth 1.7.16. That release removed `accountIssuer` from generic OAuth, and upstream migration `0465_better_auth_account_identity` re-keys `account` on `(provider_id, account_id)` instead of `(issuer, account_id)`. We no longer pass `accountIssuer`.

The issuer still binds the provider in three places:

- discovery rejects metadata whose `issuer` differs from the configured one;
- ID tokens are verified against `config.issuer`;
- `provider.issuer` is set.

Account identity is now the configured `providerId` plus the token's `sub`. Changing the issuer while keeping the same `providerId` would map the new issuer's subjects onto existing accounts, so an issuer change needs a new `providerId`. This change was flagged for Security Watch and CTO sign-off on APP-1766.

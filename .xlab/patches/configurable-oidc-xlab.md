# Static OIDC sign-in with explicit account linking

- Branch: `feat/configurable-oidc-xlab` ([#7](https://github.com/applyinnovations/paperclip/pull/7)), `fix/oidc-link-return-path` ([#11](https://github.com/applyinnovations/paperclip/pull/11)), `fix/APP-2689-oidc-discovery-retry` ([#259](https://github.com/applyinnovations/paperclip/pull/259))
- Upstream status: Candidate prepared as `feat/static-oidc-upstream`; upstream #3040 and #10411 are both `CLOSED` without merge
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

## Issuer binding (APP-2737)

The "new issuer needs a new `providerId`" rule is now enforced, with no migration. A `providerId` is bound to one issuer by a durable binding row, written before any callback can run. Its `account` rows also record the issuer, in the nullable `account.issuer` column that upstream kept after 0465 but stopped writing for OAuth accounts.

- **Binding row.** One row of Better Auth's `verification` table with id and identifier `paperclip:oidc-issuer-binding:<providerId>`, the issuer as `value` and `expires_at` 9999-12-31. The primary key allows one issuer per `providerId`. Better Auth's verification cleanup only deletes expired rows, and nothing else writes this identifier. It exists even when the `providerId` has no accounts, so two issuers can never both serve one `providerId`.
- **OIDC init** (`server/src/auth/oidc-issuer-binding.ts`). In one transaction under a per-`providerId` advisory lock (`pg_advisory_xact_lock`), init:
  - refuses when the binding row, or any account of that `providerId`, names a different issuer (this covers accounts written before 0465, when the issuer was part of the key);
  - otherwise inserts the binding row if it is absent and records the configured issuer on accounts with none (written between 0465 and this change);
  - re-reads everything before commit.
  Instances that start concurrently with different issuers are serialized: the one that waits reads the winner's binding and refuses. When refused, OIDC stays unavailable and the server logs which issuer the `providerId` is bound to. With `PAPERCLIP_AUTH_DISABLE_PASSWORD_LOGIN=true`, `auth.ready()` rejects and the server does not start.
- **Sign-in.** `user.validateUserInfo` requires the binding on every OIDC sign-in, sign-up and link of the configured `providerId`: the binding row must name the configured issuer, and no account may record another. Otherwise it refuses with `oidc_issuer_binding_mismatch`. A missing row fails closed; only init binds.
- **Account creation.** `databaseHooks.account.create.before` refuses to create an account of the configured `providerId` unless the same binding holds. Otherwise it records the configured issuer on the account (`oidcAccountIssuer`, next to `legacyAccountIssuerForCreate`).
- **`account` merge fix.** `createBetterAuthInstance` merges `oidcAccountOptions(...).account` into `account` instead of spreading it last. Spreading it last replaced `account.additionalFields`, so with OIDC configured Better Auth dropped `issuer` on every account write (credential accounts included).

To move to a new issuer, set a new `PAPERCLIP_AUTH_OIDC_PROVIDER_ID` and have users link it. Deleting or editing the binding row by hand turns OIDC sign-in off for that `providerId` until the row is restored or a restart rebinds it; restore the row only with the issuer the accounts were created under.

Regression tests: the `oidc.integration.test.ts` "issuer binding" block. It covers:
- issuer rotation;
- pre-0465 rows and unbound rows;
- a second issuer refused on an empty `providerId` before any account exists, with a replayed callback getting no session;
- two concurrent initializers against real PostgreSQL, with and without accounts;
- the sign-in check when the binding row is removed or replaced;
- an account that records another issuer.

Seam: a new module, an optional `assertIssuerBinding` hook on `oidcPlugin`, and three call sites in `createBetterAuthInstance` (init check, account-create hook, `validateUserInfo` wrapper). No migration (the fork never authors one). If upstream changes the `verification` table or drops `account.issuer`, the binding needs another home (plugin storage). It goes upstream with the rest of the static OIDC candidate.

## Checkpoint `83655e086ff5` review (APP-5370)

Upstream `#3040` and `#10411` are both `CLOSED` without merge (`mergedAt: null`). Dec 7 auth/OAuth PRs (`#23405`, `#23883`, `#23929`, `#23519`, `#23422`) cover connectors, MCP OAuth, SSH secret refs, and managed provider credential homes rather than static OIDC user sign-in. Keeping `keep-minimal`; no security replacement.

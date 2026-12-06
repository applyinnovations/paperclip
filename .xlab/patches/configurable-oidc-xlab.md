# Static OIDC sign-in with explicit account linking

- Branch: `feat/configurable-oidc-xlab` ([#7](https://github.com/applyinnovations/paperclip/pull/7)), `fix/oidc-link-return-path` ([#11](https://github.com/applyinnovations/paperclip/pull/11))
- Upstream status: Candidate prepared as `feat/static-oidc-upstream`; upstream #3040 and #10411 overlap
- Disposition: upstream-pr — prepared as `feat/static-oidc-upstream`; upstream f91e05406d0c ships no static OIDC provider (#3040 closed unmerged), so ours stays until upstream takes it

Keycloak SSO for paperclip.xlab.now. Replaces the legacy runtime SSO (upstream #3040 plus fixes) with the same identity contract: provider `xlab`, issuer `https://id.xlab.now/realms/xlab`, account key = Keycloak `sub`

## Checkpoint `f91e05406d0c` (APP-1766)

Upstream moved to Better Auth 1.7.16. That release removed `accountIssuer` from generic OAuth, and upstream migration `0465_better_auth_account_identity` re-keys `account` on `(provider_id, account_id)` instead of `(issuer, account_id)`. We no longer pass `accountIssuer`.

The issuer still binds the provider in three places:

- discovery rejects metadata whose `issuer` differs from the configured one;
- ID tokens are verified against `config.issuer`;
- `provider.issuer` is set.

Account identity is now the configured `providerId` plus the token's `sub`. Changing the issuer while keeping the same `providerId` would map the new issuer's subjects onto existing accounts, so an issuer change needs a new `providerId`. This change was flagged for Security Watch and CTO sign-off on APP-1766.

## Issuer binding (APP-2737)

The "new issuer needs a new `providerId`" rule is now enforced, with no new storage: a `providerId` is bound to the issuer its `account` rows record in the nullable `account.issuer` column (upstream kept it after 0465 but stopped writing it for OAuth accounts).

- `databaseHooks.account.create.before` records the configured issuer on every new account of the configured `providerId` (`oidcAccountIssuer`, one appended call next to `legacyAccountIssuerForCreate`).
- `createBetterAuthInstance` merges `oidcAccountOptions(...).account` into `account` instead of spreading it last. Spreading it last replaced `account.additionalFields`, so with OIDC configured Better Auth dropped `issuer` on every account write (credential accounts included).
- On OIDC init, `server/src/auth/oidc-issuer-binding.ts` refuses when any account of that `providerId` records a different issuer. That covers accounts written before 0465, when the issuer was part of the key. OIDC stays unavailable and the server logs which issuer the `providerId` is bound to; with `PAPERCLIP_AUTH_DISABLE_PASSWORD_LOGIN=true`, `auth.ready()` rejects and the server does not start.
- When the check passes, accounts with no issuer (written between 0465 and this change) are recorded under the configured issuer, so a later change is refused for them too.
- The check and the binding write run in one transaction under a per-`providerId` advisory lock (`pg_advisory_xact_lock`), then re-read. Instances that start concurrently with different issuers are serialized: the one that waits reads the winner's issuer and refuses.
- An instance that started while no account bound the `providerId` can see another issuer's accounts appear later. `user.validateUserInfo` rechecks the binding on every OIDC sign-in, sign-up and link of the configured `providerId`, and refuses with `oidc_issuer_binding_mismatch` once any account records another issuer.

To move to a new issuer, set a new `PAPERCLIP_AUTH_OIDC_PROVIDER_ID` and have users link it. Regression tests: `oidc.integration.test.ts` "issuer binding" (issuer rotation, pre-0465 rows, unbound rows, two concurrent initializers against real PostgreSQL, and sign-in recheck on a running instance).

Seam: a new module, an optional `assertIssuerBinding` hook on `oidcPlugin`, and three call sites in `createBetterAuthInstance` (init check, account-create hook, `validateUserInfo` wrapper). No migration (the fork never authors one). If upstream drops `account.issuer`, this check needs another home (plugin storage). It goes upstream with the rest of the static OIDC candidate.

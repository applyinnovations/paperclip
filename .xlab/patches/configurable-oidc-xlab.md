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

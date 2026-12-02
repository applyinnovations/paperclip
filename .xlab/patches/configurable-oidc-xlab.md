# Static OIDC sign-in with explicit account linking

- Branch: `feat/configurable-oidc-xlab` ([#7](https://github.com/applyinnovations/paperclip/pull/7)), `fix/oidc-link-return-path` ([#11](https://github.com/applyinnovations/paperclip/pull/11))
- Upstream status: Candidate prepared as `feat/static-oidc-upstream`; upstream #3040 and #10411 overlap

Keycloak SSO for paperclip.xlab.now. Replaces the legacy runtime SSO (upstream #3040 plus fixes) with the same identity contract: provider `xlab`, issuer `https://id.xlab.now/realms/xlab`, account key = Keycloak `sub`

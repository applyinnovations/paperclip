# OIDC-only sign-in (`PAPERCLIP_AUTH_DISABLE_PASSWORD_LOGIN`)

- Branch: `feat/oidc-only-login` ([#17](https://github.com/applyinnovations/paperclip/pull/17))
- Upstream status: Not yet offered
- Disposition: keep-minimal — the password-login switch has to sit in the auth routes and login UI it disables; a plugin cannot remove a host login path. Security control, kept unchanged at checkpoint f91e05406d0c

Security hardening: no username/password login on paperclip.xlab.now, enforced by the server. Off by default

Fixture hygiene (APP-2984): replaced the deployment-specific `providerId` fixture in `server/src/__tests__/password-login.test.ts` with a generic placeholder.

# OIDC-only sign-in (`PAPERCLIP_AUTH_DISABLE_PASSWORD_LOGIN`)

- Branch: `feat/oidc-only-login` ([#17](https://github.com/applyinnovations/paperclip/pull/17))
- Upstream status: Not yet offered
- Disposition: keep-minimal — the password-login switch has to sit in the auth routes and login UI it disables; a plugin cannot remove a host login path. Security control, kept unchanged at checkpoint f91e05406d0c

Security hardening: no username/password login on paperclip.xlab.now, enforced by the server. Off by default

Checkpoint `1aadbd1962a8`: upstream #25152 adds a separate `PAPERCLIP_AUTH_DISABLE_PASSWORD=true` switch (`server/src/auth/password-auth-policy.ts`, a 404 guard on the password routes in `app.ts`). The two switches stack: better-auth enables email and password only when neither is set, and the fork's `PAPERCLIP_AUTH_DISABLE_PASSWORD_LOGIN` guard, config flag and login UI behave as before. Folding the fork's flag onto upstream's switch, and shrinking this record to the UI and OIDC parts, would be a security change. It needs Security Watch and CTO sign-off and is not part of the checkpoint.

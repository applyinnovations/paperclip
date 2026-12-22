# Plugin SDK worker `ctx.http.fetch` returns a Response for null-body statuses (204, 205, 304) instead of throwing

- Branch: `APP-6991-plugin-sdk-worker-ctx-http-fetch-throws-on-null-body-statuses-204-205-304-instead-of-returning-a-response` ([#405](https://github.com/applyinnovations/paperclip/pull/405))
- Upstream status: Not yet offered; generic, to be offered upstream after merge
- Disposition: upstream-pr

Placement: one constant and one conditional in `packages/plugins/sdk/src/worker-rpc-host.ts`, in the `http.fetch` block that rebuilds the host's answer as a `Response`. The protocol types the result `body` as a string, so a bodyless answer arrives as `""`, and the Fetch standard rejects any body, even `""`, for 204, 205 and 304 (`TypeError: Response constructor: Invalid response status code`). Those statuses now get a `null` body. 101 and 103 are also null-body statuses but the constructor rejects every status outside 200-599, so they cannot be returned as a `Response` and are left alone. A test in `packages/plugins/sdk/tests/worker-rpc-host.test.ts` covers 204, 205 and 304. Nothing in it is xlab-specific.

Found while fixing APP-6947: `paperclip-plugin-github` hit it on GitHub 304 answers to its conditional (`If-None-Match`) reads, and carries a `hostFetch` adapter as a workaround. After a re-vendor with this change, that adapter never matches and can be removed.

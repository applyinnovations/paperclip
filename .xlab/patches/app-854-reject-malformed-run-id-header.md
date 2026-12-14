# APP-854: Reject malformed X-Paperclip-Run-Id at auth entry

- Branch: `APP-854-auth-malformed-x-paperclip-run-id-on-agent-key-requests-returns-500` ([#149](https://github.com/applyinnovations/paperclip/pull/149))
- Upstream status: Not yet offered; generic auth hardening, upstream candidate
- Disposition: upstream-pr

Rejects malformed `X-Paperclip-Run-Id` headers at auth middleware entry instead
of failing downstream with 500, and redacts malformed header values from HTTP
request logs.

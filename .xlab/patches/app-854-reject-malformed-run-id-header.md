# APP-854: Reject malformed X-Paperclip-Run-Id at auth entry

- Disposition: upstreamable
- Upstream PR: none yet
- Internal PR: #149
- Issue: APP-854

## Summary

Rejects malformed `X-Paperclip-Run-Id` headers at auth middleware entry instead
of failing downstream with 500, and redacts malformed header values from HTTP
request logs.

# Sandbox bridge forwards instruction bundle reads (`GET /api/agents/:id/instructions-bundle[/file]`)

- Branch: `APP-1707-allow-agent-reads-of-instruction-bundles-through-the-sandbox-bridge` ([#205](https://github.com/applyinnovations/paperclip/pull/205))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

The sandbox callback bridge's route allowlist had no instruction bundle entry, so every agent read returned 403 `Route not allowed`, even for the caller's own bundle, which blocked `paperclip-bootstrap`'s `make drift` (APP-1705). Both GETs are now forwarded; `PATCH`/`PUT`/`DELETE` and the other bundle routes (`candidates`, `history`, `revision`, `diff`) stay denied. The server still enforces same company (foreign → 404), an `agents:read` grant and responsible-user authority. Skill docs and the generated runner API reference list both reads.

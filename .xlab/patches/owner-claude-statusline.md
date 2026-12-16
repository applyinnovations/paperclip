# Separate opt-in owner readings for Claude Code

- Branch: `fix/owner-claude-statusline`
- Upstream status: Not yet offered
- Disposition: upstream-pr

Some Claude Code headless sessions supply reset times without utilization. Provide a separate display path for percentages supplied by the owner's interactive client. Retain the existing offline renderer. The optional publisher authenticates only to the fixed xlab Paperclip origin via the existing CLI profile. It sends no transcript, provider credentials or inferred values. For one confirmed shared allowance, the owner can supply up to four explicit bindings. Each request is scoped to its own grant and is cached independently. Never sum these duplicate views of one plan.

Server-side grant checks cover ingestion and collection. Owner reports use isolated in-memory gauges, have a short lifetime and cannot influence scheduling or provider usage. Keep the xlab-specific publisher local if upstream adopts the server contract.

The offline publisher tests and embedded database tests cover redaction, binding, expiration, grant changes and isolation from quota enforcement. Setup and removal are documented in `.xlab/claude-statusline.md`.

The optional local owner reader can also confirm an unchanged window with a new SDK measurement. Use only the published Agent SDK client on the owner's computer. A bound reader checks the current account locally and drops reports on profile changes. Normal redraws retain the original freshness rules.

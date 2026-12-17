# Separate opt-in owner readings for Claude Code

- Branch: `fix/owner-claude-statusline`, `fix/owner-quota-refresh-20261217` ([#484](https://github.com/applyinnovations/paperclip/pull/484))
- Upstream status: Not yet offered
- Disposition: upstream-pr

Some Claude Code headless sessions supply reset times without utilization. Provide a separate display path for percentages supplied by the owner's interactive client. Retain the existing offline renderer. The optional publisher authenticates only to the fixed xlab Paperclip origin via the existing CLI profile. It sends no transcript, provider credentials or inferred values. For one confirmed shared allowance, the owner can supply up to four explicit bindings. Each request is scoped to its own grant and is cached independently. Never sum these duplicate views of one plan.

Server-side grant checks cover ingestion and collection. Owner reports use isolated in-memory gauges, have a short lifetime and cannot influence scheduling or provider usage. Keep the xlab-specific publisher local if upstream adopts the server contract.

The offline publisher tests and embedded database tests cover redaction, binding, expiration, grant changes and isolation from quota enforcement. Setup and removal are documented in `.xlab/claude-statusline.md`.

The optional reader uses the published Agent SDK on the owner's computer.
A bound reader checks the account locally and stops on profile changes.
Only a fresh, independent SDK observation can confirm an unchanged value.
A redraw cannot renew a reading. Missing windows retain their original
expiry. Offline SDK fixtures cover these cases alongside the server tests.
The personal timer is a separate opt-in. Stop it before rollback. See
[owner setup and removal](../claude-statusline.md).

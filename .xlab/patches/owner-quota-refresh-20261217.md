# Subscription readings from active clients and an opt-in personal SDK

- Branch: `fix/owner-quota-refresh-20261217`
- Upstream status: Not yet offered
- Disposition: upstream-pr

A provider can report a reset without a percentage. A missing percentage
prevents operators from seeing a plan approach its limit. Preserve exact
reported periods and the observation time. Keep account activity separate.

- Refresh explicitly selected owner grants through the client already in use.
  See [connection settings](../../doc/connections/AI-CONNECTIONS.md). Empty or
  invalid scopes start no checks. Keep the separate Google pilot restriction.
- Preserve bounded, timestamped Codex tier metadata in the store, checkpoint
  and exporter. Discard pre-change samples when forecasting a new tier.
- Keep Claude reads on the owner's machine. Only an independent fresh SDK
  reading may renew a matching value. Never update an absent window.
  See [owner setup and removal](../claude-statusline.md).

Run the scoped PR checks, including membership, session, retry, checkpoint,
metrics and local fake SDK tests. A deployment requires a separate opt-in.
Verify live numbers against the client at the original observation time.
Remove scopes and stop the optional personal timer to revert. No migration.

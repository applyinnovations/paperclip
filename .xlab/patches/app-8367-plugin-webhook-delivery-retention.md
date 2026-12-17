# Delete expired `plugin_webhook_deliveries` rows in bounded batches

- Branch: `APP-8367-build-add-bounded-retention-for-plugin_webhook_deliveries-supersedes-app-7768-491-paperclip` (supersedes #491 / `APP-7768-build-add-bounded-retention-for-plugin_webhook_deliveries-paperclip`)
- Upstream status: Not yet offered; generic retention fix, to be offered upstream after merge
- Disposition: upstream-pr
- Review-by: 2027-03-17
- Why-not-Layer-0: deleting `plugin_webhook_deliveries` rows needs the server's database handle and has to run on `deliveryWork` with the idle-sleep probe and pre-drain shutdown like the other retention sweeps; a plugin cannot reach another plugin's delivery rows, and config or deployments alone cannot add a sweep. No existing record covers this table. The logic lives in two new files (`plugin-webhook-delivery-retention.ts`, `plugin-webhook-delivery-retention-work.ts`); upstream files get only config keys, a queue topic, one metrics line and the worker wiring.

Upstream keeps every `plugin_webhook_deliveries` row forever, each with the
raw request body and headers (TOAST). The table is a diagnostics log: the
plugin dashboard reads only the 10 newest rows per plugin and nothing replays
stored payloads (APP-8367, superseding APP-7768; part of APP-7730).

The change adds a `deliveryWork` sweep (`plugin-webhook-delivery-retention`)
that deletes whole rows, oldest first, in keyset batches of 500 (at most 20
per sweep, 5 s continuation, hourly recheck when caught up):

- `success`/`succeeded` rows 3 days after creation
  (`PAPERCLIP_PLUGIN_WEBHOOK_DELIVERY_SETTLED_RETENTION_DAYS`, floor 1);
- `failed` rows 14 days after `coalesce(finished_at, created_at)`
  (`PAPERCLIP_PLUGIN_WEBHOOK_DELIVERY_FAILED_RETENTION_DAYS`, floor 3);
- `pending`/`processing` rows older than both 24 hours and the failed window.

`PAPERCLIP_PLUGIN_WEBHOOK_DELIVERY_RETENTION_ENABLED=false` disables it and
`PAPERCLIP_PLUGIN_WEBHOOK_DELIVERY_RETENTION_DRY_RUN=true` only logs. Each
sweep that deletes logs `plugin webhook delivery retention`, and
`paperclip_plugin_webhook_delivery_retention_deleted_total{class}` counts
deleted rows. No migration: `EXPLAIN` on 39k rows (8 MB heap) is a seq scan
with a top-N sort, about 50 ms per batch.

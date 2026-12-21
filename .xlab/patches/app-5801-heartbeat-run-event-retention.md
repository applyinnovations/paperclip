# Prune expired non-essential `heartbeat_run_events` rows in bounded batches

- Branch: `APP-7479-unblock-stranded-pr-applyinnovations-paperclip-444-implementer_unknown` (supersedes `APP-5801-add-retention-pruning-for-heartbeat_run_events-1-45-gb-397-mb-24h-unbounded`)
- Upstream status: Not yet offered; generic retention fix, to be offered upstream after merge
- Disposition: upstream-pr
- Review-by: 2027-01-15
- Why-not-Layer-0: `heartbeat_run_events` pruning directly owns PostgreSQL row deletion coordinated with `heartbeat_runs`, `issues`, and `native_run_finalizations`, must preserve core server query predicates (`issueContextUsage`, `listAttentionExhaustedRuns`, `deliveredQueuedCommentIds`, `OWN_PROCESS_START_EVENT_TYPES`), and runs on `deliveryWork` alongside `heartbeat-run-retention`. A plugin or Layer-0 wrapper cannot participate in `deliveryWork` drain/sleep probes or stay single-sourced with core event constants without duplicating server invariants. All retention logic lives in two isolated files (`heartbeat-run-event-retention.ts` and `heartbeat-run-event-retention-work.ts`), keeping upstream edits minimal (config env vars, queue topic, and worker wiring).

Upstream keeps every `heartbeat_run_events` row forever, including high-volume
streaming deltas (`item.delta`), tool execution traces (`tool.execution.*`,
tool `item.started`/`item.completed`), and raw log lines even after full run
logs are archived and `heartbeat_runs` payloads are slimmed (APP-2371). On long-running
instances this causes unbounded PostgreSQL heap, TOAST, and index growth
(APP-5801, APP-2251, APP-5786).

The change adds a batched background retention worker (`heartbeat-run-event-retention`)
following the exact `deliveryWork` pattern of `heartbeat-run-retention.ts`
(extends `app-2371-heartbeat-run-payload-retention.md`):

- Configured via `PAPERCLIP_HEARTBEAT_RUN_EVENT_RETENTION_DAYS` (default `2`,
  `0` disables) and `PAPERCLIP_HEARTBEAT_RUN_EVENT_VERBOSE_RETENTION_HOURS`
  (default `12`, `0` disables early verbose tier).
- Only prunes settled terminal runs that have no active/leased
  `native_run_finalizations` and are either superseded by a newer run (same
  agent and issue/unkeyed scope) or belong to a closed issue (`done`/`cancelled`).
- Early verbose tier (default 12h) prunes high-volume streaming/tool/log rows
  once `s3_segments` log export is finalized (`log_bytes IS NOT NULL`), while
  keeping conversation messages, turn lifecycles, and plan receipts until the
  full retention window (default 2d).
- Permanently preserves context-window usage (`item.completed` with
  `kind = 'usage'`), compaction counters (`context.compacted`), retry-exhaustion
  receipts (`lifecycle` / `Bounded retry exhausted%`), queued-comment and
  handoff read receipts (`turn.accepted`, `turn.started`, `run.result.accepted`,
  `task_history.read`, `child_task.read`, `chat_handoff.completed_read`,
  `chat_interaction.declined_read`, and bootstrap-retry `turn.submitted`),
  server-authored process/stop events (`OWN_PROCESS_START_EVENT_TYPES`,
  `native.local_process_stopped`, `native.stopped_conversation_verified`), and
  `adapter.invoke`.
- Adds no database migration and uses existing indexes (`heartbeat_runs`,
  `heartbeat_run_events_run_seq_uq`, `heartbeat_run_events_company_run_idx`).

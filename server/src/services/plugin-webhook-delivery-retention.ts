import { pluginWebhookDeliveries, type Db } from "@paperclipai/db";
import { Counter, type Registry } from "@prometheus-io/client";
import { sql, type SQL } from "drizzle-orm";
import { logger } from "../middleware/logger.js";

/**
 * Bounded retention for `plugin_webhook_deliveries`.
 *
 * The webhook route writes one row per inbound delivery, with the raw request
 * body and headers. The table is a bounded delivery log: the plugin dashboard
 * reads only the newest rows, and nothing replays stored payloads. This sweep
 * deletes whole rows once they leave their window (deleting is cheaper than
 * rewriting TOASTed `payload`/`headers` in place):
 *
 * - `settled`: `status` in `success` (live) or `succeeded` (legacy) and
 *   `created_at` older than `settledRetentionDays` (default 3).
 * - `failed`: `status = 'failed'` and `coalesce(finished_at, created_at)`
 *   older than `failedRetentionDays` (default 14).
 * - `abandoned`: `status` in `pending`/`processing`, `created_at` older than
 *   24 hours and older than `failedRetentionDays`.
 *
 * Any other status, and any row younger than its window, is never touched.
 * Rows go oldest first (`created_at`, `id`) in bounded batches with a keyset
 * cursor, so a backlog drains over several short sweeps.
 */

export const PLUGIN_WEBHOOK_DELIVERY_SETTLED_RETENTION_DEFAULT_DAYS = 3;
export const PLUGIN_WEBHOOK_DELIVERY_FAILED_RETENTION_DEFAULT_DAYS = 14;
/** Pending/processing rows younger than this are live deliveries, whatever the failed window. */
export const PLUGIN_WEBHOOK_DELIVERY_ABANDONED_GUARD_MS = 24 * 60 * 60 * 1000;

const SETTLED_STATUSES = ["success", "succeeded"] as const;
const FAILED_STATUSES = ["failed"] as const;
const ABANDONED_STATUSES = ["pending", "processing"] as const;

const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_MAX_BATCHES_PER_SWEEP = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

export type PluginWebhookDeliveryRetentionClass = "settled" | "failed" | "abandoned";
const RETENTION_CLASSES: readonly PluginWebhookDeliveryRetentionClass[] = ["settled", "failed", "abandoned"];

export type PluginWebhookDeliveryRetentionCursor = { createdAt: Date; id: string };
export type PluginWebhookDeliveryRetentionResult = {
  /** Rows deleted (or, in dry run, that would have been deleted), by class. */
  settled: number;
  failed: number;
  abandoned: number;
  deleted: number;
  dryRun: boolean;
  /** True when the sweep stopped at its batch budget or abort signal and should continue soon. */
  hasMore: boolean;
  /** Where the next sweep resumes; null once a pass finishes. */
  cursor: PluginWebhookDeliveryRetentionCursor | null;
};

export interface PluginWebhookDeliveryRetentionOptions {
  /** Days a settled delivery is kept. Production floors (>= 1) are applied in `config.ts`. */
  settledRetentionDays?: number;
  /** Days a failed or abandoned delivery is kept. Production floors (>= 3) are applied in `config.ts`. */
  failedRetentionDays?: number;
  /** Count eligible rows and log them without deleting. */
  dryRun?: boolean;
  batchSize?: number;
  maxBatchesPerSweep?: number;
}

// Process-wide deleted-row totals, exported as a Prometheus counter.
const deletedTotals: Record<PluginWebhookDeliveryRetentionClass, number> = { settled: 0, failed: 0, abandoned: 0 };

/** Registers `paperclip_plugin_webhook_delivery_retention_deleted_total{class}` on the process metrics registry. */
export function registerPluginWebhookDeliveryRetentionMetrics(registry: Registry): void {
  new Counter({
    name: "paperclip_plugin_webhook_delivery_retention_deleted_total",
    help: "plugin_webhook_deliveries rows deleted by retention in this process, by class (settled, failed, abandoned).",
    labelNames: ["class"],
    registers: [registry],
    collect() {
      this.reset();
      for (const retentionClass of RETENTION_CLASSES) {
        this.inc({ class: retentionClass }, deletedTotals[retentionClass]);
      }
    },
  });
}

/** For tests. */
export function resetPluginWebhookDeliveryRetentionMetricsForTest(): void {
  for (const retentionClass of RETENTION_CLASSES) deletedTotals[retentionClass] = 0;
}

function textListSql(values: readonly string[]): SQL {
  return sql.join(values.map((value) => sql`${value}`), sql`, `);
}

const settledStatusesSql = textListSql(SETTLED_STATUSES);
const failedStatusesSql = textListSql(FAILED_STATUSES);
const abandonedStatusesSql = textListSql(ABANDONED_STATUSES);

function positiveDays(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Math.max(1, Math.floor(value ?? fallback));
}

export function pluginWebhookDeliveryRetentionService(
  db: Db,
  options: PluginWebhookDeliveryRetentionOptions = {},
) {
  const settledRetentionDays = positiveDays(
    options.settledRetentionDays,
    PLUGIN_WEBHOOK_DELIVERY_SETTLED_RETENTION_DEFAULT_DAYS,
  );
  const failedRetentionDays = positiveDays(
    options.failedRetentionDays,
    PLUGIN_WEBHOOK_DELIVERY_FAILED_RETENTION_DEFAULT_DAYS,
  );
  const dryRun = options.dryRun === true;
  const batchSize = positiveInteger(options.batchSize, DEFAULT_BATCH_SIZE);
  const maxBatchesPerSweep = positiveInteger(options.maxBatchesPerSweep, DEFAULT_MAX_BATCHES_PER_SWEEP);

  function eligibleSql(now: Date, after: PluginWebhookDeliveryRetentionCursor | null): SQL {
    const settledCutoff = new Date(now.getTime() - settledRetentionDays * DAY_MS).toISOString();
    const failedCutoffMs = now.getTime() - failedRetentionDays * DAY_MS;
    const failedCutoff = new Date(failedCutoffMs).toISOString();
    const abandonedCutoff = new Date(
      Math.min(failedCutoffMs, now.getTime() - PLUGIN_WEBHOOK_DELIVERY_ABANDONED_GUARD_MS),
    ).toISOString();
    return sql`
      select d.id, d.created_at,
        case
          when d.status in (${settledStatusesSql}) then 'settled'
          when d.status in (${failedStatusesSql}) then 'failed'
          else 'abandoned'
        end as retention_class
      from ${pluginWebhookDeliveries} d
      where (
        (d.status in (${settledStatusesSql}) and d.created_at < ${settledCutoff}::timestamptz)
        or (d.status in (${failedStatusesSql})
          and coalesce(d.finished_at, d.created_at) < ${failedCutoff}::timestamptz)
        or (d.status in (${abandonedStatusesSql}) and d.created_at < ${abandonedCutoff}::timestamptz)
      )
      ${after
        ? sql`and (d.created_at, d.id) > (${after.createdAt.toISOString()}::timestamptz, ${after.id}::uuid)`
        : sql.empty()}
      order by d.created_at asc, d.id asc
      limit ${batchSize}
    `;
  }

  type BatchRow = { id: string; created_at: Date | string; retention_class: PluginWebhookDeliveryRetentionClass };

  async function runBatch(now: Date, after: PluginWebhookDeliveryRetentionCursor | null): Promise<BatchRow[]> {
    if (dryRun) return db.execute<BatchRow>(eligibleSql(now, after));
    return db.execute<BatchRow>(sql`
      with doomed as (${eligibleSql(now, after)})
      delete from ${pluginWebhookDeliveries} d
      using doomed
      where d.id = doomed.id
      returning doomed.id, doomed.created_at, doomed.retention_class
    `);
  }

  function lastOf(rows: readonly BatchRow[]): PluginWebhookDeliveryRetentionCursor {
    // `returning` does not keep the CTE's order, so take the largest key.
    let last: PluginWebhookDeliveryRetentionCursor | null = null;
    for (const row of rows) {
      const createdAt = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
      if (
        !last
        || createdAt.getTime() > last.createdAt.getTime()
        || (createdAt.getTime() === last.createdAt.getTime() && row.id > last.id)
      ) {
        last = { createdAt, id: row.id };
      }
    }
    return last!;
  }

  /**
   * One bounded pass, oldest first, resuming at `cursor`: at most
   * `maxBatchesPerSweep` statements of at most `batchSize` rows each.
   */
  async function sweep(
    now = new Date(),
    cursor: PluginWebhookDeliveryRetentionCursor | null = null,
    signal?: AbortSignal,
  ): Promise<PluginWebhookDeliveryRetentionResult> {
    const result: PluginWebhookDeliveryRetentionResult = {
      settled: 0,
      failed: 0,
      abandoned: 0,
      deleted: 0,
      dryRun,
      hasMore: false,
      cursor,
    };
    let batches = 0;
    let finished = false;
    while (batches < maxBatchesPerSweep && !signal?.aborted) {
      const rows = await runBatch(now, result.cursor);
      batches++;
      for (const row of rows) result[row.retention_class]++;
      result.deleted += rows.length;
      if (rows.length < batchSize) {
        finished = true;
        result.cursor = null;
        break;
      }
      result.cursor = lastOf(rows);
    }
    result.hasMore = !finished && batches > 0;

    if (!dryRun) {
      for (const retentionClass of RETENTION_CLASSES) deletedTotals[retentionClass] += result[retentionClass];
    }
    if (result.deleted > 0 || result.hasMore) {
      logger.info(
        {
          settled: result.settled,
          failed: result.failed,
          abandoned: result.abandoned,
          deleted: result.deleted,
          hasMore: result.hasMore,
          dryRun,
          settledRetentionDays,
          failedRetentionDays,
        },
        "plugin webhook delivery retention",
      );
    }
    return result;
  }

  return { sweep, settledRetentionDays, failedRetentionDays, dryRun };
}

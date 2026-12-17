import { heartbeatRuns, nativeRunFinalizations, runUsageReceipts, type Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { logger } from "../middleware/logger.js";

type Tier = "A" | "B";
type Options = {
  tierADays: number;
  tierBDays: number;
  dryRun: boolean;
  runBatchSize?: number;
  deleteBatchSize?: number;
  maxBatchesPerSweep?: number;
};

const deletedTotals = { A: 0, B: 0 };
export function receiptRetentionDeleted(tier: Tier) {
  return deletedTotals[tier];
}

// Recorder and native producer handoffs fence the previous owner. Independent
// late delta sources have no fence and depend on receipt identity for replay.
// Comparing canonical sequence text avoids casting malformed JSON to int.
const pinned = sql`
  not exists (
    select 1 from ${runUsageReceipts} newer
    where newer.company_id = u.company_id and newer.run_id = u.run_id
      and newer.source_id = u.source_id and newer.sequence > u.sequence
  )
  or u.sequence::text = r.usage_json->'accountingReceiptSourceFences'->>u.source_id::text
  or (u.source_id::text is distinct from r.usage_json->>'accountingReceiptSourceId'
      and jsonb_typeof(r.usage_json->'accountingReceiptSourceFences'->u.source_id::text)
        is distinct from 'number')
  or u.id::text in (
    r.usage_json->>'accountingReceiptId',
    r.usage_json->>'accountingReconciledReceiptId',
    r.usage_json->>'accountingLateReceiptId'
  )
`;

type Batch = {
  tier: Tier;
  last_id: string;
  page_size: number;
  eligible: number;
  runs: number;
  pinned: number;
  deleted: number;
};

export function runUsageReceiptRetentionService(db: Db, options: Options) {
  const dryRun = options.dryRun !== false;
  const tierADays = Math.max(3, Math.floor(options.tierADays));
  const tierBDays = Math.max(30, tierADays, Math.floor(options.tierBDays));
  const runLimit = Math.max(1, Math.floor(options.runBatchSize ?? 50));
  const deleteLimit = Math.max(1, Math.floor(options.deleteBatchSize ?? 500));
  const maxBatches = Math.max(1, Math.floor(options.maxBatchesPerSweep ?? 20));

  async function sweep(now = new Date(), cursor: string | null = null, signal?: AbortSignal) {
    const cutoff = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
    const totals = {
      A: { deleted: 0, pinnedKept: 0, runsChecked: 0 },
      B: { deleted: 0, pinnedKept: 0, runsChecked: 0 },
    };
    let hasMore = true;
    for (let i = 0; i < maxBatches && !signal?.aborted; i++) {
      // One snapshot per page. Lock in run ID order like receipt acceptance,
      // skipping busy runs until the next pass. B takes precedence over A.
      const rows = await db.execute<Batch>(sql`
        with page as materialized (
          select id from ${heartbeatRuns}
          where finished_at is not null and finished_at < ${cutoff(tierADays)}::timestamptz
            ${cursor ? sql`and id > ${cursor}::uuid` : sql.empty()}
          order by id limit ${runLimit}
        ), runs as materialized (
          select r.id, r.company_id, r.usage_json,
            case when r.finished_at < ${cutoff(tierBDays)}::timestamptz then 'B' else 'A' end as tier
          from page join ${heartbeatRuns} r on r.id = page.id
          where r.status in ('succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted')
            and r.cost_accounted_at is not null and r.cost_accounting_pending = false
            and r.usage_json->>'accountingLateReceiptPending' is distinct from 'true'
            and coalesce(r.usage_json->'accountingLateReceiptDebts', 'null'::jsonb) in ('null'::jsonb, '{}'::jsonb)
            and r.usage_json->>'accountingSourceReceiptPending' is null
            and not exists (
              select 1 from ${nativeRunFinalizations} nrf
              where nrf.company_id = r.company_id and nrf.run_id = r.id
                and (nrf.phase not in ('committed', 'terminal_failure') or nrf.lease_owner is not null)
            )
            and r.finished_at is not null and r.finished_at < ${cutoff(tierADays)}::timestamptz
          order by r.id
          ${dryRun ? sql.empty() : sql`for update of r skip locked`}
        ), classified as materialized (
          select u.id, r.id as run_id, r.tier,
            case when r.tier = 'B' then false else (${pinned}) is true end as pinned
          from runs r
          -- Keep the receipt lookup parameterized by company and run.
          cross join lateral (
            select id, company_id, run_id, source_id, sequence from ${runUsageReceipts}
            where company_id = r.company_id and run_id = r.id offset 0
          ) u
        ), removed as (
          ${dryRun ? sql`select tier from classified where not pinned` : sql`
            delete from ${runUsageReceipts} target
            using (select id, tier from classified where not pinned limit ${deleteLimit}) doomed
            where target.id = doomed.id returning doomed.tier
          `}
        )
        select t.tier, (select id from page order by id desc limit 1) as last_id,
          (select count(*)::int from page) as page_size,
          count(distinct c.run_id)::int as runs,
          count(*) filter (where c.pinned)::int as pinned,
          count(*) filter (where not c.pinned)::int as eligible,
          (select count(*)::int from removed where removed.tier = t.tier) as deleted
        from (values ('A'), ('B')) t(tier)
        left join classified c on c.tier = t.tier group by t.tier
      `);
      const drained = dryRun || rows.every(row => row.eligible === row.deleted);
      for (const row of rows) {
        const total = totals[row.tier];
        total.deleted += row.deleted;
        if (!dryRun) deletedTotals[row.tier] += row.deleted;
        total.runsChecked += row.runs;
        if (drained) total.pinnedKept += row.pinned;
      }
      // Only a full live delete can leave more rows in this slice.
      if (!drained) continue;
      if (rows[0].page_size < runLimit) {
        cursor = null;
        hasMore = false;
        break;
      }
      cursor = rows[0].last_id;
    }
    for (const tier of ["A", "B"] as const) {
      if (totals[tier].deleted > 0 || hasMore || dryRun) {
        logger.info({ tier, ...totals[tier], hasMore, dryRun, tierADays, tierBDays }, "run usage receipt retention");
      }
    }
    return { ...totals, cursor, hasMore };
  }
  return { sweep };
}

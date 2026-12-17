import type { Db } from "@paperclipai/db";
import { Counter, Gauge, type Registry } from "@prometheus-io/client";
import { sql, type SQL } from "drizzle-orm";
import { logger } from "../middleware/logger.js";

const ALWAYS_PRESENT = ["openai", "github", "grafana"] as const;
const BOUNDED_CONNECTION_PROVIDERS = [...ALWAYS_PRESENT, "anthropic", "google", "other"] as const;
const KINDS = ["connection_intent", "provider_choice"] as const;
type Provider = typeof BOUNDED_CONNECTION_PROVIDERS[number];
type Kind = typeof KINDS[number];

type Company = { companyId: string; company: string; companyPrefix: string };
type Card = {
  interactionId: string;
  issueId: string;
  issueIdentifier: string | null;
  issueStatus: string;
  kind: Kind;
  provider: Provider;
  dismissed: boolean;
  epoch: number;
};
type Slice = {
  labels: { kind: Kind; provider: Provider; dismissed: string; issue_state: string };
  count: number;
  newest: number;
};
type Snapshot = Map<string, Company & {
  pending: Map<string, Slice>;
  suppressed: Map<Provider, number>;
  ids: Set<string>;
  items: Card[];
  hasUndismissed: boolean;
}>;

function boundedProvider(slug: SQL) {
  const providers = sql.join(BOUNDED_CONNECTION_PROVIDERS.map(p => sql`${p}`), sql`, `);
  return sql`case when ${slug} in (${providers}) then ${slug} else 'other' end`;
}

function slice(pending: Map<string, Slice>, kind: Kind, provider: Provider, dismissed: boolean, state: string) {
  const key = [kind, provider, dismissed, state].join(":");
  let row = pending.get(key);
  if (!row) {
    row = { labels: { kind, provider, dismissed: String(dismissed), issue_state: state }, count: 0, newest: 0 };
    pending.set(key, row);
  }
  return row;
}

export async function queryConnectionInteractionSnapshot(db: Db): Promise<Snapshot> {
  // Keep payloads in Postgres. As in providerChoiceQuestionServices, search the
  // legacy list first. Take one match so compatibility copies count only once.
  const [companies, cards, counts] = await Promise.all([
    db.execute<Company>(sql`select id as "companyId", name as company, issue_prefix as "companyPrefix" from companies`),
    db.execute<Card & { companyId: string }>(sql`
      with pending as materialized (
        select iti.company_id, iti.id, iti.created_at, iti.issue_id, i.identifier, i.status,
          iti.dismissed_at is not null as dismissed,
          case when iti.kind = 'connection_intent' then iti.kind else 'provider_choice' end as kind,
          case when iti.kind = 'connection_intent' then
            lower(coalesce(iti.payload->'upstreamService'->>'slug', iti.payload->>'serviceSlug', ''))
          else (
            select split_part(q->>'id', ':', 2)
            from jsonb_array_elements(
              (case when jsonb_typeof(iti.payload->'questions') = 'array'
                then iti.payload->'questions' else '[]'::jsonb end) ||
              (case when jsonb_typeof(iti.payload#>'{questionSet,questions}') = 'array'
                then iti.payload#>'{questionSet,questions}' else '[]'::jsonb end)
            ) with ordinality as questions(q, pos)
            where q->>'id' ~ '^connection-provider:([a-z0-9][a-z0-9-]{0,79})$'
            order by pos limit 1
          ) end as slug
        from issue_thread_interactions iti
        join issues i on i.id = iti.issue_id and i.company_id = iti.company_id
        where iti.status = 'pending' and iti.kind in ('connection_intent', 'ask_user_questions')
          and i.hidden_at is null and i.harness_kind is null
      )
      select company_id as "companyId", id as "interactionId", issue_id as "issueId",
        identifier as "issueIdentifier", status as "issueStatus", kind, dismissed,
        ${boundedProvider(sql`slug`)} as provider, extract(epoch from created_at)::float8 as epoch
      from pending where slug is not null order by created_at desc, id asc
    `),
    db.execute<{ companyId: string; provider: Provider; total: number }>(sql`
      select company_id as "companyId",
        ${boundedProvider(sql`lower(coalesce(details->>'serviceSlug', ''))`)} as provider,
        count(*)::float8 as total
      from activity_log where action = 'connection.request_suppressed'
      group by company_id, 2
    `),
  ]);

  const snapshot: Snapshot = new Map();
  for (const company of companies) {
    const pending = new Map<string, Slice>();
    for (const provider of ALWAYS_PRESENT) {
      for (const kind of KINDS) {
        for (const dismissed of [false, true]) {
          slice(pending, kind, provider, dismissed, "open");
          slice(pending, kind, provider, dismissed, "closed");
        }
      }
    }
    snapshot.set(company.companyId, {
      ...company, pending, suppressed: new Map(ALWAYS_PRESENT.map(p => [p, 0])),
      ids: new Set(), items: [], hasUndismissed: false,
    });
  }
  for (const card of cards) {
    const company = snapshot.get(card.companyId);
    if (!company) continue;
    const closed = card.issueStatus === "done" || card.issueStatus === "cancelled";
    const row = slice(company.pending, card.kind, card.provider, card.dismissed, closed ? "closed" : "open");
    row.count++;
    row.newest = Math.max(row.newest, card.epoch);
    company.ids.add(card.interactionId);
    company.hasUndismissed ||= !card.dismissed;
    if (company.items.length < 50) company.items.push(card);
  }
  for (const row of counts) snapshot.get(row.companyId)?.suppressed.set(row.provider, row.total);
  return snapshot;
}

type Log = Record<"info" | "warn", (fields: Record<string, unknown>, message: string) => void>;

function createSnapshotLogger(log: Log) {
  const previous = new Map<string, { at: number; ids: Set<string> }>();
  return (snapshot: Snapshot, now: number) => {
    for (const id of previous.keys()) if (!snapshot.has(id)) previous.delete(id);
    for (const { companyId, company, companyPrefix, ids, items, hasUndismissed } of snapshot.values()) {
      const last = previous.get(companyId);
      if (last && ids.size === last.ids.size && [...ids].every(id => last.ids.has(id))
        && (!ids.size || now - last.at < 30 * 60_000)) continue;

      log[hasUndismissed ? "warn" : "info"]({
        event: "pending_connection_interactions_snapshot",
        companyId, company, companyPrefix, count: ids.size, truncated: ids.size > items.length,
        items: items.map(({ interactionId, issueId, issueIdentifier, issueStatus, kind, provider, dismissed, epoch }) => ({
          interactionId, issueId, issueIdentifier, issueStatus, kind, provider, dismissed,
          createdAt: new Date(epoch * 1000).toISOString(),
        })),
      }, "Pending connection interactions");
      previous.set(companyId, { at: now, ids });
    }
  };
}

export function registerConnectionInteractionMetrics(
  registry: Registry,
  db: Db,
  options: { now?: () => number; logger?: Log } = {},
) {
  const now = options.now ?? Date.now;
  const emit = createSnapshotLogger(options.logger ?? logger);
  let cached: Snapshot = new Map();
  let loadedAt: number | undefined;
  let inFlight: Promise<void> | undefined;

  function refresh(): Promise<void> {
    if (inFlight) return inFlight;
    if (loadedAt !== undefined && now() - loadedAt < 30_000) return Promise.resolve();
    inFlight = queryConnectionInteractionSnapshot(db).then(snapshot => {
      cached = snapshot;
      loadedAt = now();
      try {
        emit(snapshot, loadedAt);
      } catch {
        // A diagnostic sink failure must not break the entire metrics endpoint.
      }
    }, () => failures.inc()).finally(() => { inFlight = undefined; });
    return inFlight;
  }

  const failures = new Counter({
    name: "paperclip_connection_interaction_metrics_refresh_failures_total",
    help: "Failed connection interaction snapshot loads.",
    registers: [registry],
    collect: refresh,
  });
  new Gauge({
    name: "paperclip_connection_interaction_metrics_snapshot_timestamp_seconds",
    help: "Unix time of the last successful connection interaction snapshot, or zero before success.",
    registers: [registry],
    async collect() {
      await refresh();
      this.set((loadedAt ?? 0) / 1000);
    },
  });
  function gauge(name: string, help: string, field: "count" | "newest") {
    new Gauge({
      name, help, registers: [registry],
      labelNames: ["company_id", "company", "kind", "provider", "dismissed", "issue_state"],
      async collect() {
        await refresh();
        this.reset();
        for (const { companyId, company, pending } of cached.values()) {
          for (const row of pending.values()) this.set({ company_id: companyId, company, ...row.labels }, row[field]);
        }
      },
    });
  }
  gauge("paperclip_pending_connection_interactions", "Pending connection cards by issue state.", "count");
  gauge("paperclip_pending_connection_interactions_newest_created_timestamp_seconds",
    "Unix creation time of the newest pending connection card, or zero when empty.", "newest");
  new Counter({
    name: "paperclip_connection_requests_suppressed_total",
    help: "Connection requests suppressed since the start of the activity log.",
    labelNames: ["company_id", "company", "provider"],
    registers: [registry],
    async collect() {
      await refresh();
      this.reset();
      for (const { companyId, company, suppressed } of cached.values()) {
        for (const [provider, count] of suppressed) this.inc({ company_id: companyId, company, provider }, count);
      }
    },
  });
}

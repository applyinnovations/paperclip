import { randomUUID } from "node:crypto";
import { Registry } from "@prometheus-io/client";
import { activityLog, companies, createDb, issues, issueThreadInteractions, type Db } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  closeTestDatabase, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { createProcessMetricsRegistry } from "../process-metrics.js";
import { registerConnectionInteractionMetrics } from "./connection-interaction-metrics.js";

const pending = "paperclip_pending_connection_interactions";
const newest = pending + "_newest_created_timestamp_seconds";
const suppressed = "paperclip_connection_requests_suppressed_total";
const freshness = "paperclip_connection_interaction_metrics_snapshot_timestamp_seconds";
const failures = "paperclip_connection_interaction_metrics_refresh_failures_total";

function collector(db: Db) {
  const registry = new Registry();
  const log = { info: vi.fn(), warn: vi.fn() };
  let now = 100_000;
  registerConnectionInteractionMetrics(registry, db, { logger: log, now: () => now });
  return { log, scrape: (elapsed = 0) => {
    now += elapsed;
    return registry.metrics();
  } };
}

it("shares in-flight loads, reports cold failures and retains the last good snapshot", async () => {
  const execute = vi.fn().mockRejectedValue(new Error("unavailable"));
  const { log, scrape } = collector({ execute } as unknown as Db);
  const [cold] = await Promise.all([scrape(), scrape()]);
  expect(cold).toContain(freshness + " 0");
  expect(cold).toContain(failures + " 1");
  expect(log.info).not.toHaveBeenCalled();
  execute.mockResolvedValueOnce([{ companyId: "a", company: "A", companyPrefix: "AC" }])
    .mockResolvedValueOnce([]).mockResolvedValueOnce([{ companyId: "a", provider: "github", total: 12 }]);
  const good = await scrape();
  expect(good).toContain(freshness + " 100");
  expect(good).toContain(suppressed + '{company_id="a",company="A",provider="github"} 12');
  expect(await scrape(29_999)).toBe(good);
  expect(execute).toHaveBeenCalledTimes(6);
  expect(await scrape(1)).toBe(good.replace(failures + " 1", failures + " 2"));
  expect(log.info).toHaveBeenCalledTimes(1);
});

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("connection interaction snapshot", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-connection-metrics-");
    db = createDb(database.connectionString);
  }, 30_000);
  afterAll(async () => { await closeTestDatabase(db, database); });

  it("exposes only pending visible cards, complete zero slices and append-only suppression totals", async () => {
    expect(createProcessMetricsRegistry({ db }).getSingleMetric(pending)).toBeDefined();
    expect(createProcessMetricsRegistry().getSingleMetric(pending)).toBeUndefined();
    const [{ id: companyId }, empty] = await db.insert(companies).values([
      { name: "Acme", issuePrefix: "AC" }, { name: "Empty", issuePrefix: "EM" },
    ]).returning();
    const common = { companyId, title: "private-title", description: "private-description" };
    const [open, done, cancelled, hidden, harness] = await db.insert(issues).values([
      { ...common, status: "blocked", identifier: "AC-1" }, { ...common, status: "done" },
      { ...common, status: "cancelled" }, { ...common, hiddenAt: new Date() }, { ...common, harnessKind: "test" },
    ]).returning();
    const created = "2026-11-30T03:18:55.586Z";
    const intent = { serviceSlug: "OpenAI", secret: "private-secret" };
    const question = { id: "connection-provider:github", prompt: "private-prompt" };
    const id = randomUUID();
    async function add(issueId: string, payload: object, opts: {
      choice?: boolean; status?: string; dismissed?: boolean; latest?: boolean;
    } = {}) {
      await db.execute(sql`
        insert into issue_thread_interactions
          (id, company_id, issue_id, payload, kind, status, dismissed_at, created_at, summary, created_by_user_id)
        values (${opts.latest ? id : randomUUID()}, ${companyId}, ${issueId}, ${JSON.stringify(payload)}::jsonb,
          ${opts.choice ? "ask_user_questions" : "connection_intent"}, ${opts.status ?? "pending"},
          ${opts.dismissed ? created : null}, ${opts.latest ? created : "2026-01-01T00:00:00Z"},
          'private-summary', 'private-user')`);
    }
    await add(open.id, intent, { latest: true });
    await add(open.id, intent);
    await add(done.id, { ...intent, upstreamService: { slug: "Grafana" } }, { dismissed: true });
    await add(cancelled.id, { questions: [{ id: "other" }, question], questionSet: { questions: [question] } },
      { choice: true });
    await add(open.id, { questions: {}, questionSet: { questions: [{ id: "connection-provider:google" }] } },
      { choice: true, dismissed: true });
    await add(open.id, { serviceSlug: "private-unknown" });
    await add(open.id, { serviceSlug: "anthropic" });
    await add(open.id, { questions: ["other", "connection-provider:OpenAI", "connection-provider:" + "x".repeat(81)]
      .map(id => ({ id })) }, { choice: true });
    await add(hidden.id, intent);
    await add(harness.id, intent);
    await add(open.id, intent, { status: "resolved" });
    await add(open.id, { questions: [question] }, { choice: true, status: "withdrawn" });
    const event = { companyId, actorId: "private-actor", entityType: "issue", entityId: open.id,
      action: "connection.request_suppressed", details: { serviceSlug: "GitHub" } };
    await db.insert(activityLog).values([event, { ...event, action: "other" },
      { ...event, details: { serviceSlug: "private-service" } }]);

    const { scrape, log } = collector(db);
    const text = await scrape();
    const company = `company_id="${companyId}",company="Acme"`;
    const labels = `{${company},kind="connection_intent",provider="openai",dismissed="false",issue_state="open"}`;
    expect(text).toContain(pending + labels + " 2");
    expect(text).toContain(newest + labels + " " + Date.parse(created) / 1000);
    expect(text).toContain('kind="connection_intent",provider="grafana",dismissed="true",issue_state="closed"} 1');
    expect(text).toContain('kind="provider_choice",provider="github",dismissed="false",issue_state="closed"} 1');
    expect(text).toContain('kind="provider_choice",provider="google",dismissed="true",issue_state="open"} 1');
    for (const provider of ["other", "anthropic"]) {
      expect(text).toContain(`kind="connection_intent",provider="${provider}",dismissed="false",issue_state="open"} 1`);
    }
    for (const [metric, count] of [[pending, 24], [newest, 24], [suppressed, 3]] as const) {
      const zeros = text.split("\n").filter(line => line.startsWith(metric + `{company_id="${empty.id}"`));
      expect(new Set(zeros).size).toBe(count);
      expect(zeros.every(line => line.endsWith(" 0"))).toBe(true);
    }
    expect(text).toContain(suppressed + `{${company},provider="github"} 1`);
    expect(text).toContain(suppressed + `{${company},provider="other"} 1`);
    expect(log.info).toHaveBeenCalledWith({
      event: "pending_connection_interactions_snapshot", companyId: empty.id, company: "Empty",
      companyPrefix: "EM", count: 0, truncated: false, items: [],
    }, expect.any(String));
    const report = log.warn.mock.calls[0][0];
    expect(report.count).toBe(7);
    const tied = report.items.slice(1).map((item: { interactionId: string }) => item.interactionId);
    expect(tied).toEqual([...tied].sort());
    expect(report.items[0]).toEqual({ interactionId: id, issueId: open.id, issueIdentifier: "AC-1",
      issueStatus: "blocked", kind: "connection_intent", provider: "openai", dismissed: false, createdAt: created });
    expect(text + JSON.stringify(report)).not.toContain("private-");
    expect(text).not.toContain(open.id);
    expect(text).not.toContain(id);
    await db.insert(activityLog).values(event);
    expect(await scrape(30_000)).toContain(suppressed + `{${company},provider="github"} 2`);
    expect(log.warn).toHaveBeenCalledTimes(1);
    await db.delete(issueThreadInteractions).where(eq(issueThreadInteractions.companyId, companyId));
    expect(await scrape(30_000)).toContain(newest + labels + " 0");
    expect(log.info.mock.calls.at(-1)?.[0]).toMatchObject({ companyId, count: 0, items: [] });
  });
});

it("debounces on the complete ID set and considers severity beyond the first 50 items", async () => {
  const company = { companyId: "a", company: "A", companyPrefix: "AC" };
  const cards = Array.from({ length: 51 }, (_, i) => ({
    companyId: "a", interactionId: String(i), dismissed: i < 50, epoch: 100 - i,
    issueStatus: "done", kind: "connection_intent", provider: "github", title: "private-title",
  }));
  const execute = vi.fn();
  const { log, scrape } = collector({ execute } as unknown as Db);
  function load(ms: number) {
    execute.mockResolvedValueOnce([company]).mockResolvedValueOnce(cards).mockResolvedValueOnce([]);
    return scrape(ms);
  }
  await load(0);
  const report = log.warn.mock.calls[0][0];
  expect(report).toMatchObject({ count: 51, truncated: true });
  expect(report.items).toHaveLength(50);
  expect(report.items[49].interactionId).toBe("49");
  expect(JSON.stringify(report)).not.toContain("private-title");
  await load(30_000);
  expect(log.warn).toHaveBeenCalledTimes(1);
  await load(30 * 60_000 - 30_000);
  expect(log.warn).toHaveBeenCalledTimes(2);
  cards[50].interactionId = "another";
  await load(30_000);
  expect(log.warn).toHaveBeenCalledTimes(3);
  const removed = cards.pop()!;
  await load(30_000);
  expect(log.info.mock.calls[0][0]).toMatchObject({ count: 50, truncated: false });
  cards.push(removed);
  await load(30_000);
  expect(log.warn).toHaveBeenCalledTimes(4);
  cards.length = 0;
  await load(30_000);
  await load(30 * 60_000);
  expect(log.info).toHaveBeenCalledTimes(2);
});

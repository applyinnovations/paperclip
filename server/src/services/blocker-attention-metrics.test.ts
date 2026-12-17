import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issueRecoveryActions, issueRelations, issues, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { createProcessMetricsRegistry } from "../process-metrics.js";
import { attentionService } from "./attention.js";
import { terminalBlockerAutoWakeFingerprint } from "./attention-source-eligibility.js";
import { queryBlockerAttentionSnapshot, type BlockerAttentionSnapshot } from "./blocker-attention-metrics.js";
import { PluginMetricsBridge } from "./plugin-metrics-bridge.js";
import { ROUTABLE_BLOCKED_ROLLOUT_AT } from "./routable-blocked.js";

const hour = 3_600_000;
const userId = "private-user";
const sensitive = { title: "private-title", description: "private-description", userId, email: "private@example.org",
  prompt: "private-prompt", comment: "private-comment", secret: "private-secret" };

describe.skipIf(!(await getEmbeddedPostgresTestSupport()).supported)("live blocker feed parity", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("blocker-metrics-");
    db = createDb(temporary.connectionString);
  }, 30_000);
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  it("collapses human intermediates and cancelled edges across both feeds and the badge", async () => {
    const companyId = randomUUID(), manager = randomUUID(), owner = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "Sample", issuePrefix: "ABC" }, { name: "Empty", issuePrefix: "EMP" },
    ]);
    await db.insert(agents).values({ id: manager, companyId, name: "Manager" });
    // An unavailable owner cannot auto-wake, so a live manager run tests manager routing in isolation.
    await db.insert(agents).values({ id: owner, companyId, name: "Worker", status: "paused", reportsTo: manager });
    const ago = (hours: number) => new Date(Date.now() - hours * hour);
    const transition = { blockedTransitionAt: new Date(+ROUTABLE_BLOCKED_ROLLOUT_AT + 1000),
      unblockDescriptor: { owner: "board" as const, action: sensitive.prompt } };
    let number = 0;
    async function issue(fields: Partial<typeof issues.$inferInsert> = {}) {
      const [row] = await db.insert(issues).values({
        companyId, identifier: `ABC-${++number}`, title: sensitive.title, description: sensitive.description,
        status: "blocked", createdAt: ago(30), updatedAt: ago(30), ...fields,
      }).returning();
      return row!;
    }
    async function managed(hours: number) {
      const root = await issue({ status: "todo", assigneeAgentId: owner });
      await db.insert(activityLog).values({
        companyId, actorId: "system", action: "issue.terminal_blocker_manager_escalation",
        entityType: "issue", entityId: root.id, createdAt: ago(hours),
        details: { fingerprint: terminalBlockerAutoWakeFingerprint(root), ...sensitive },
      });
      return root;
    }
    const recent = await managed(1), expired = await managed(25);
    const human = await issue({ status: "blocked", assigneeUserId: userId });
    const cancelled = await issue({ status: "cancelled" });
    const leaf = await issue(transition);
    const first = await issue(transition), second = await issue(transition);
    const edges = [
      [recent, first], [first, second], [second, await issue(transition)],
      [expired, await issue()], [human, await issue()], [cancelled, await issue()],
      [cancelled, await issue({ status: "todo", assigneeUserId: userId })],
    ] as const;
    await db.insert(issueRelations).values(edges.map(([root, child]) =>
      ({ companyId, issueId: root.id, relatedIssueId: child.id, type: "blocks" as const })));

    const service = attentionService(db);
    async function check() {
      const snap = await queryBlockerAttentionSnapshot(db);
      expect(snap.companies.find(row => row.company === "Empty")?.cards).toEqual([]);
      for (const value of Object.values(sensitive)) expect(JSON.stringify(snap)).not.toContain(value);
      const row = snap.companies.find(row => row.companyId === companyId)!;
      expect(row).toMatchObject({ suppressedIntermediateBlockedOwnerCount: 3, duplicateRootCount: 0 });
      const visible = row.cards.filter(card => card.surfaced);
      for (const summaryOnly of [false, true]) {
        const feed = await service.list(companyId, { userId, summaryOnly });
        const live = feed.items.filter(item => item.sourceKind === "blocker_attention");
        expect(live.map(item => item.dedupKey).sort()).toEqual(visible.map(card => card.dedupKey).sort());
        for (const item of live) {
          const card = visible.find(card => card.dedupKey === item.dedupKey)!;
          expect(item.detail?.kind === "blocker" ? item.detail.blockedTaskCount ?? 0 : 0).toBe(card.blockedTaskCount);
        }
        expect(feed.countsBySourceKind.blocker_attention).toBe(visible.length);
      }
      expect((await service.summary(companyId, { userId })).countsBySourceKind.blocker_attention).toBe(visible.length);
      return row.cards;
    }

    const initial = await check();
    expect(initial).toEqual(expect.arrayContaining([
      expect.objectContaining({ rootIssueId: recent.id, surfaced: false, escalationState: "suppressed_manager_within_sla", blockedTaskCount: 3 }),
      expect.objectContaining({ rootIssueId: expired.id, surfaced: true, escalationState: "surfaced_manager_sla_expired" }),
      expect.objectContaining({ rootIssueId: human.id, ownerKind: "user", surfaced: true }),
      expect.objectContaining({ rootIssueId: leaf.id, cardKind: "blocked_owner" }),
      expect.objectContaining({ rootIssueId: cancelled.id, cardKind: "cancelled_blocker", blockedTaskCount: 2 }),
    ]));
    await db.update(activityLog).set({ createdAt: ago(25) }).where(eq(activityLog.entityId, recent.id));
    expect((await check()).filter(card => card.rootIssueId === recent.id)).toMatchObject([
      { surfaced: true, escalationState: "surfaced_manager_sla_expired", blockedTaskCount: 3 },
    ]);
    await db.insert(heartbeatRuns).values({ companyId, agentId: manager, status: "running", contextSnapshot: { issueId: recent.id } });
    expect((await check()).filter(card => card.rootIssueId === recent.id)).toMatchObject([
      { surfaced: false, escalationState: "suppressed_manager_active" },
    ]);

    const [failed] = await db.insert(heartbeatRuns).values({
      companyId, agentId: owner, issueId: expired.id, scopeKind: "issue", status: "failed",
      errorCode: "native_provider_usage_limit", error: sensitive.secret,
    }).returning();
    await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: expired.id, kind: "active_run_watchdog", ownerType: "board",
      cause: "native_provider_usage_limit", fingerprint: "limit", nextAction: sensitive.comment, evidence: { runId: failed!.id },
    });
    expect((await check()).find(card => card.rootIssueId === expired.id)).toMatchObject({
      surfaced: false, escalationState: "suppressed_provider_limit",
    });
  });
});

function sample(count = 1): BlockerAttentionSnapshot {
  const cards = Array.from({ length: count }, (_, i) => [true, false].map(surfaced => {
    const id = String(2 * i + Number(surfaced)).padStart(3, "0");
    return {
      ...sensitive, dedupKey: `blocker:${id}`, cardKind: "terminal_blocker" as const, rootIssueId: id,
      rootIdentifier: `ABC-${id}`, blockedTaskCount: i + 1, ownerKind: "agent" as const, hasReachableManager: true,
      escalationState: surfaced ? "surfaced_manager_sla_expired" as const : "suppressed_manager_within_sla" as const,
      managerEscalatedAt: new Date(hour - i * 1000).toISOString(), managerEscalationAgeSeconds: i, surfaced,
    };
  })).flat();
  const empty = { companyId: "empty", company: "Empty", companyPrefix: "EMP", cards: [],
    suppressedIntermediateBlockedOwnerCount: 0, duplicateRootCount: 0 };
  return { slaSeconds: 86400, companies: [empty, { ...empty, companyId: "busy", company: "Busy", companyPrefix: "ABC",
    cards, suppressedIntermediateBlockedOwnerCount: 3 }] };
}

const prefix = "paperclip_attention_blocker_";
it("reserves all six metrics and exports bounded zero series and transitive impact", async () => {
  const bridge = new PluginMetricsBridge();
  const registry = createProcessMetricsRegistry({ blockerAttention: { loadSnapshot: async () => sample(2), logger: { info: vi.fn() } } });
  const body = await registry.metrics();
  const names = ["cards", "blocked_tasks_total", "suppressed_intermediates", "duplicate_roots",
    "metrics_snapshot_timestamp_seconds", "metrics_refresh_failures_total"];
  for (const name of names) {
    expect(bridge.record("example", prefix + name, 1)).toBe(false);
    expect(body).toContain("# TYPE " + prefix + name + " ");
  }
  const lines = body.split("\n").filter(line => line.startsWith(prefix));
  const empty = lines.filter(line => line.includes('company_id="empty"'));
  expect(empty).toHaveLength(19);
  expect(empty.every(line => line.endsWith(" 0"))).toBe(true);
  const states = empty.filter(line => line.startsWith(prefix + "cards")).map(line =>
    [line.match(/card_kind="(.*?)"/)?.[1], line.match(/escalation_state="(.*?)"/)?.[1], line.match(/surfaced="(.*?)"/)?.[1]]);
  expect(states).toHaveLength(11);
  expect(states).toEqual(expect.arrayContaining([
    ["blocked_owner", "leaf_blocked_owner", "true"], ["cancelled_blocker", "cancelled_blocker", "true"],
    ...["manager_sla_expired", "human_or_unmanaged"].map(s => ["terminal_blocker", "surfaced_" + s, "true"]),
    ...["provider_limit", "auto_wake_active", "auto_wake_pending", "zero_impact", "manager_active",
      "manager_within_sla", "manager_not_escalated"].map(s => ["terminal_blocker", "suppressed_" + s, "false"]),
  ]));
  for (const flag of ["true", "false"]) {
    expect(lines.some(line => line.startsWith(prefix + "blocked_tasks_total") && line.endsWith(`surfaced="${flag}"} 3`))).toBe(true);
    expect(lines.some(line => line.startsWith(prefix + "cards") && line.endsWith(`surfaced="${flag}"} 2`))).toBe(true);
  }
  for (const value of Object.values(sensitive)) expect(body).not.toContain(value);
});

it("shares concurrent loads, caches for a minute and preserves the last good values on error", async () => {
  let time = hour;
  const loadSnapshot = vi.fn(async () => sample()).mockRejectedValueOnce(new Error("offline"));
  const registry = createProcessMetricsRegistry({ blockerAttention: { loadSnapshot, now: () => time, logger: { info: vi.fn() } } });
  expect(await registry.metrics()).toContain(prefix + "metrics_snapshot_timestamp_seconds 0");
  const [body] = await Promise.all([registry.metrics(), registry.metrics()]);
  expect(body).toContain(prefix + "metrics_snapshot_timestamp_seconds 3600");
  time += 59_999;
  await registry.metrics();
  expect(loadSnapshot).toHaveBeenCalledTimes(2);
  time++;
  loadSnapshot.mockRejectedValueOnce(new Error("offline"));
  const fallback = await registry.metrics();
  expect(loadSnapshot).toHaveBeenCalledTimes(3);
  expect(fallback).toContain(prefix + "metrics_snapshot_timestamp_seconds 3600");
  expect(fallback).toContain(prefix + "metrics_refresh_failures_total 2");
  expect(fallback).toContain('escalation_state="suppressed_manager_within_sla",surfaced="false"} 1');
});

it("logs startup, structural changes beyond the limits and periodic snapshots without free text or age churn", async () => {
  let time = hour;
  const snapshot = sample(51);
  const busy = snapshot.companies[1]!;
  const info = vi.fn();
  const registry = createProcessMetricsRegistry({ blockerAttention: {
    loadSnapshot: async () => snapshot, now: () => time, logger: { info },
  } });
  await registry.metrics();
  expect(info).toHaveBeenCalledTimes(2);
  expect(info.mock.calls[0]![0]).toMatchObject({ companyId: "empty", surfacedCardCount: 0, cardsTruncated: false });
  const record = info.mock.calls[1]![0];
  expect(record).toMatchObject({
    event: "blocker_attention_snapshot", surfacedCardCount: 51, suppressedTerminalCount: 51,
    surfacedByKind: { terminal_blocker: 51, blocked_owner: 0, cancelled_blocker: 0 },
    suppressedByState: { suppressed_manager_within_sla: 51, suppressed_manager_active: 0 },
    cardsTruncated: true, managerEscalatedSuppressedTruncated: true,
  });
  expect(record.surfacedCards).toHaveLength(50);
  expect(record.managerEscalatedSuppressed).toHaveLength(50);
  expect(record.surfacedCards[0].blockedTaskCount).toBe(51);
  expect(record.managerEscalatedSuppressed[0].managerEscalationAgeSeconds).toBe(50);
  const tick = async (minutes = 1) => { time += minutes * 60_000; await registry.metrics(); };
  busy.cards[0]!.managerEscalationAgeSeconds!++;
  busy.cards.reverse();
  await tick(29);
  expect(info).toHaveBeenCalledTimes(2);
  await tick();
  expect(info).toHaveBeenCalledTimes(4);
  busy.cards.at(-2)!.blockedTaskCount = 0;
  await tick();
  expect(info).toHaveBeenCalledTimes(5);
  busy.cards.at(-1)!.escalationState = "suppressed_manager_active";
  await tick();
  expect(info).toHaveBeenCalledTimes(6);
  busy.suppressedIntermediateBlockedOwnerCount++;
  await tick();
  expect(info).toHaveBeenCalledTimes(7);
  busy.duplicateRootCount++;
  await tick();
  expect(info).toHaveBeenCalledTimes(8);
  for (const value of Object.values(sensitive)) expect(JSON.stringify(info.mock.calls)).not.toContain(value);
});

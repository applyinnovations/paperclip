/**
 * Owner assertions from Claude Code's status line or a local SDK usage read.
 * Neither proves account identity. Keep these observations completely separate
 * from AI usage, account selection, quota holds, credential access and billing.
 */
import { Gauge, type Registry } from "@prometheus-io/client";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import {
  companies, companyMemberships, connectionGrantMembers, connectionGrants, toolConnections, type Db,
} from "@paperclipai/db";
import { notFound, unprocessable } from "../errors.js";
import { normalizeCompanySlug, sanitizeOpaqueAccountId } from "./ai-usage-store.js";

const WINDOW_SECONDS = { five_hour: 18_000, seven_day: 604_800 } as const;
const MAX_AGE_SECONDS = 30 * 60;
const MAX_REPORTS = 500;
const reading = z.object({
  used_percentage: z.number().finite().min(0).max(100),
  resets_at: z.number().int().positive().optional(),
}).strict();

export const claudeOwnerReportSchema = z.object({
  grantId: z.string().uuid(),
  observedAt: z.number().int().positive(),
  // Only an explicit owner read can re-confirm an unchanged percentage.
  // Legacy status lines omit this field and may redraw old values at any time.
  source: z.literal("claude_sdk_usage").optional(),
  five_hour: reading.optional(),
  seven_day: reading.optional(),
}).strict().refine((value) => value.five_hour || value.seven_day);
type Period = keyof typeof WINDOW_SECONDS;
type Value = z.infer<typeof reading>;
type Reading = Value & { observedAt: number; lastDraw?: Value };
type Binding = { companyId: string; connectionId: string; grantId: string; userId: string };
type Target = Binding & { version: string; companySlug: string };
type Report = Target & { windows: Partial<Record<Period, Reading>> };
const periods = Object.keys(WINDOW_SECONDS) as Period[];
const stores = new WeakMap<Db, Map<string, Report>>();

function reports(db: Db) {
  let entries = stores.get(db);
  if (!entries) {
    entries = new Map();
    stores.set(db, entries);
  }
  return entries;
}

// Resolve the current, single human audience in one statement. In particular,
// an empty organization audience would normally allow every member. It must
// never authorize ingest or continued display of a personal status-line report.
// Select only identifiers and lifecycle metadata, no auth or provider material.
async function authorizedTargets(db: Db, grantIds: string[]) {
  const g = connectionGrants;
  const c = toolConnections;
  const m = connectionGrantMembers;
  const u = companyMemberships;
  const rows = await db.select({
    grantId: g.id, companyId: g.companyId, connectionId: c.id,
    userId: g.createdByUserId, grantUpdatedAt: g.updatedAt,
    memberId: m.id, membershipId: u.id, issuePrefix: companies.issuePrefix, name: companies.name,
  }).from(g)
    .innerJoin(c, and(eq(c.id, g.connectionId), eq(c.companyId, g.companyId)))
    .innerJoin(companies, eq(companies.id, g.companyId))
    .innerJoin(u, and(eq(u.companyId, g.companyId), eq(u.principalType, "user"),
      eq(u.principalId, g.createdByUserId), eq(u.status, "active"), ne(u.membershipRole, "viewer")))
    .leftJoin(m, and(eq(m.grantId, g.id), eq(m.companyId, g.companyId)))
    .where(and(
      inArray(g.id, grantIds), eq(g.status, "active"), isNull(g.revokedAt),
      eq(c.createdByUserId, g.createdByUserId), eq(c.enabled, true),
      eq(c.connectionPurpose, "ai"), eq(c.status, "active"), eq(c.healthStatus, "ok"),
      sql`${c.config} #>> '{ai,method}' = 'subscription'`,
      sql`${c.config} #>> '{ai,provider}' = 'anthropic'`,
      sql`(${c.config} #>> '{ai,routing}') IS NULL`,
      sql`((${g.kind} = 'user' AND ${g.subjectUserId} = ${g.createdByUserId})
        OR (${g.kind} = 'organization' AND ${m.subjectType} = 'user'
          AND ${m.subjectId} = ${g.createdByUserId}))`,
      sql`NOT EXISTS (
        SELECT 1 FROM ${m} other_member
        WHERE other_member.company_id = ${g.companyId} AND other_member.grant_id = ${g.id}
          AND (other_member.subject_type <> 'user' OR other_member.subject_id <> ${g.createdByUserId})
      )`,
    ));
  return new Map(rows.map((r) => [r.grantId, {
    grantId: r.grantId, companyId: r.companyId, connectionId: r.connectionId,
    userId: r.userId!, companySlug: normalizeCompanySlug({ ...r, id: r.companyId }),
    version: [r.membershipId, r.memberId, r.grantUpdatedAt.getTime()].join(":"),
  }]));
}

function matches(target: Target | undefined, binding: Binding): target is Target {
  return !!target && target.companyId === binding.companyId && target.userId === binding.userId
    && target.grantId === binding.grantId && target.connectionId === binding.connectionId;
}

function isCurrent(window: Reading, now: number) {
  return window.observedAt > now - MAX_AGE_SECONDS && (window.resets_at == null || window.resets_at > now);
}

function sameValue(a: Value | undefined, b: Value) {
  return a?.used_percentage === b.used_percentage && a.resets_at === b.resets_at;
}

export async function recordClaudeOwnerReport(
  db: Db, actor: Omit<Binding, "grantId">, input: unknown, now = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  const parsed = claudeOwnerReportSchema.safeParse(input);
  if (!parsed.success || !z.string().uuid().safeParse(actor.connectionId).success
    || !z.string().uuid().safeParse(actor.companyId).success) throw unprocessable("Invalid Claude usage report");
  const { grantId, observedAt } = parsed.data;
  if (observedAt > now || observedAt < now - 60) throw unprocessable("The Claude observation must be current");
  for (const period of periods) {
    const reset = parsed.data[period]?.resets_at;
    if (reset != null && (reset <= now || reset > observedAt + WINDOW_SECONDS[period] + 60)) {
      throw unprocessable("Invalid reset time for this Claude window");
    }
  }
  const target = (await authorizedTargets(db, [grantId])).get(grantId);
  if (!matches(target, { ...actor, grantId })) throw notFound("AI connection not found");
  const store = reports(db);
  const old = store.get(target.connectionId);
  const windows = old && matches(target, old) && old.version === target.version ? { ...old.windows } : {};
  let changed = false;
  for (const period of periods) {
    const value = parsed.data[period];
    const previous = windows[period];
    if (!value || (previous && observedAt <= previous.observedAt)) continue;
    // Remember the last redraw separately. An unchanged terminal can repaint
    // after a newer SDK read, even after the local five-minute cache expires.
    const sdk = parsed.data.source === "claude_sdk_usage";
    if (!sdk && (sameValue(previous, value) || sameValue(previous?.lastDraw, value))) continue;
    windows[period] = { ...value, observedAt, lastDraw: sdk ? previous?.lastDraw : value };
    changed = true;
  }
  if (!changed) return false;
  if (!old && store.size >= MAX_REPORTS) store.delete(store.keys().next().value!);
  store.set(target.connectionId, { ...target, windows });
  return true;
}

async function currentReports(db: Db) {
  const store = reports(db);
  const pending = [...store.values()];
  if (!pending.length) return [];
  const current = await authorizedTargets(db, pending.map((r) => r.grantId));
  const now = Math.floor(Date.now() / 1000);
  return pending.flatMap((report) => {
    if (store.get(report.connectionId) !== report) return [];
    const target = current.get(report.grantId);
    if (!matches(target, report) || target.version !== report.version || target.companySlug !== report.companySlug) {
      store.delete(report.connectionId);
      return [];
    }
    return periods.flatMap((period) => {
      const window = report.windows[period];
      if (!window || !isCurrent(window, now)) return [];
      return [{ window, labels: {
        provider: "anthropic", account_id: sanitizeOpaqueAccountId(report.connectionId),
        company_slug: report.companySlug, window_id: `claude.${period}`,
      } }];
    });
  });
}

export function registerOwnerReportMetrics(registry: Registry, db: Db) {
  // A scrape collects all three gauges concurrently. Share its access check.
  let pending: ReturnType<typeof currentReports> | undefined;
  for (const [name, field, help] of [
    ["paperclip_ai_owner_report_used_percent", "used_percentage", "Percentage supplied by the connection owner, for display only."],
    ["paperclip_ai_owner_report_observed_timestamp_seconds", "observedAt", "Time of the owner's last SDK read or distinct status-line reading."],
    ["paperclip_ai_owner_report_reset_timestamp_seconds", "resets_at", "Window reset time supplied by the connection owner."],
  ] as const) {
    new Gauge({
      name, help, labelNames: ["provider", "account_id", "company_slug", "window_id"], registers: [registry],
      async collect() {
        this.reset();
        pending ??= currentReports(db).catch(() => []).finally(() => { pending = undefined; });
        for (const { window, labels } of await pending) {
          const value = window[field];
          if (value != null) this.set(labels, value);
        }
      },
    });
  }
}

import { describe, expect, it } from "vitest";
import { PROVIDER_RATE_LIMITS_SCHEMA, type ProviderRateLimitSnapshot } from "@paperclipai/shared";
import { createAiUsageStore } from "./ai-usage-store.js";
import {
  createQuotaHoldNoticeDeduplicator,
  evaluatePreemptiveQuotaHold,
  formatAiQuotaContextLine,
  getPreemptiveQuotaHoldThresholdPercent,
  isLowPriorityRun,
  quotaHoldNoticeKey,
} from "./ai-quota-policy.js";

function runSnapshot(input: {
  provider: "anthropic" | "openai" | "google";
  observedAt: string;
  windows: Array<{ id: string; label: string; usedPercent: number | null; resetsAt: string | null }>;
}): ProviderRateLimitSnapshot {
  return {
    schema: PROVIDER_RATE_LIMITS_SCHEMA,
    provider: input.provider,
    observedAt: input.observedAt,
    credits: null,
    limitReached: null,
    windows: input.windows.map((w) => ({
      id: w.id,
      label: w.label,
      shortLabel: w.id,
      windowMinutes: w.id === "5h" ? 300 : 10080,
      usedPercent: w.usedPercent,
      resetsAt: w.resetsAt,
      status: "allowed",
    })),
  };
}

describe("ai-quota-policy (APP-6362)", () => {
  describe("formatAiQuotaContextLine", () => {
    it("formats remaining quota and next reset for known active windows", () => {
      const now = Date.parse("2026-12-13T01:00:00.000Z");
      const store = createAiUsageStore({ now: () => now });
      const summary = store.recordRunObservation({
        provider: "anthropic",
        accountId: "conn-1",
        companySlug: "acme",
        snapshot: runSnapshot({
          provider: "anthropic",
          observedAt: "2026-12-13T00:55:00.000Z",
          windows: [
            { id: "5h", label: "5h", usedPercent: 38, resetsAt: "2026-12-13T05:00:00.000Z" },
            { id: "7d", label: "7d", usedPercent: 15, resetsAt: "2026-12-19T00:00:00.000Z" },
          ],
        }),
      });

      expect(formatAiQuotaContextLine(summary, { nowMs: now })).toBe(
        "AI quota (anthropic): 5h 62% remaining (resets 2026-12-13T05:00Z), 7d 85% remaining (resets 2026-12-19T00:00Z)",
      );
    });

    it("omits unavailable, stale, and already-reset windows and never fabricates 0%", () => {
      const now = Date.parse("2026-12-13T06:00:00.000Z");
      const store = createAiUsageStore({ now: () => now });
      const summary = store.recordRunObservation({
        provider: "google",
        accountId: "conn-g",
        companySlug: "acme",
        snapshot: runSnapshot({
          provider: "google",
          observedAt: "2026-12-13T05:55:00.000Z",
          windows: [
            { id: "unknown", label: "unknown", usedPercent: null, resetsAt: "2026-12-13T08:00:00.000Z" },
            { id: "expired", label: "expired", usedPercent: 95, resetsAt: "2026-12-13T05:00:00.000Z" },
            { id: "daily", label: "daily", usedPercent: 25.5, resetsAt: "2026-12-14T00:00:00.000Z" },
          ],
        }),
      });

      const line = formatAiQuotaContextLine(summary, { nowMs: now });
      expect(line).toBe("AI quota (google): daily 74.5% remaining (resets 2026-12-14T00:00Z)");
      expect(line).not.toContain("unknown");
      expect(line).not.toContain("expired");
    });

    it("returns null when summary is null or has no known active windows", () => {
      const now = Date.parse("2026-12-13T06:00:00.000Z");
      const store = createAiUsageStore({ now: () => now });
      const summary = store.recordRunObservation({
        provider: "google",
        accountId: "conn-empty",
        companySlug: "acme",
        snapshot: runSnapshot({
          provider: "google",
          observedAt: "2026-12-13T05:55:00.000Z",
          windows: [
            { id: "daily", label: "daily", usedPercent: null, resetsAt: null },
          ],
        }),
      });

      expect(formatAiQuotaContextLine(null, { nowMs: now })).toBeNull();
      expect(formatAiQuotaContextLine(summary, { nowMs: now })).toBeNull();
    });
  });

  describe("isLowPriorityRun", () => {
    it("identifies low-priority issues and timer/routine wakeups", () => {
      expect(isLowPriorityRun({ invocationSource: "assignment", issuePriority: "low" })).toBe(true);
      expect(isLowPriorityRun({ invocationSource: "timer", issuePriority: null })).toBe(true);
      expect(isLowPriorityRun({ invocationSource: "automation", wakeReason: "routine_check", issuePriority: "medium" })).toBe(true);
    });

    it("never marks high, critical, or manual on-demand runs as low-priority", () => {
      expect(isLowPriorityRun({ invocationSource: "assignment", issuePriority: "high" })).toBe(false);
      expect(isLowPriorityRun({ invocationSource: "assignment", issuePriority: "critical" })).toBe(false);
      expect(isLowPriorityRun({ invocationSource: "timer", issuePriority: "high" })).toBe(false);
      expect(isLowPriorityRun({ invocationSource: "on_demand", triggerDetail: "manual", issuePriority: "low" })).toBe(false);
      expect(isLowPriorityRun({ invocationSource: "assignment", issuePriority: "medium" })).toBe(false);
    });
  });

  describe("evaluatePreemptiveQuotaHold", () => {
    it("does not hold work on a manual subscription reading", () => {
      const now = new Date("2026-12-13T01:00:00Z");
      for (const provider of ["google", "openai"] as const) {
        const store = createAiUsageStore({ now: () => now.getTime() });
        const binding = { provider, accountId: "conn-1", companySlug: "acme" };
        store.recordCheckObservation({ ...binding, usage: {
          status: "ok", checkedAt: now.toISOString(), limits: [{
            id: "weekly", label: "Weekly", usedPercent: 99, resetsAt: "2026-12-15T01:00:00Z",
            scope: null, windowDurationSeconds: null, remainingPercent: 1, used: null, limit: null,
            remaining: null, unit: "percent", limitReached: null, allowed: null,
          }],
        } });
        expect(evaluatePreemptiveQuotaHold({ ...binding, connectionId: "conn-1", now, store })).toBeNull();
      }
    });

    it("triggers when usedPercent >= 90 (or custom threshold)", () => {
      const now = Date.parse("2026-12-13T01:00:00.000Z");
      const store = createAiUsageStore({ now: () => now });
      store.recordRunObservation({
        provider: "openai",
        accountId: "conn-1",
        companySlug: "acme",
        snapshot: runSnapshot({
          provider: "openai",
          observedAt: "2026-12-13T00:55:00.000Z",
          windows: [
            { id: "5h", label: "5h", usedPercent: 92, resetsAt: "2026-12-13T05:00:00.000Z" },
          ],
        }),
      });

      const hold = evaluatePreemptiveQuotaHold({
        provider: "openai",
        accountId: "conn-1",
        connectionId: "conn-1",
        companySlug: "acme",
        now: new Date(now),
        store,
      });
      expect(hold).not.toBeNull();
      expect(hold).toMatchObject({
        provider: "openai",
        accountId: "conn-1",
        windowId: "5h",
        usedPercent: 92,
        thresholdPercent: 90,
        reason: "used_percent_threshold",
        resetReported: true,
      });
      expect(hold!.resetAt.toISOString()).toBe("2026-12-13T05:00:00.000Z");

      // Higher threshold does not trigger.
      expect(evaluatePreemptiveQuotaHold({
        provider: "openai",
        accountId: "conn-1",
        companySlug: "acme",
        now: new Date(now),
        thresholdPercent: 95,
        store,
      })).toBeNull();
    });

    it("triggers when projectedUsedPercentAtReset > 100 even below 90% used", () => {
      let currentNow = Date.parse("2026-12-13T00:00:00.000Z");
      const store = createAiUsageStore({ now: () => currentNow });

      // Burn 30% in 30 minutes => 60%/hr; with 2 hours left before reset, projected = 70 + 120 = 190% > 100%.
      store.recordRunObservation({
        provider: "anthropic",
        accountId: "conn-burn",
        companySlug: "acme",
        snapshot: runSnapshot({
          provider: "anthropic",
          observedAt: "2026-12-13T00:00:00.000Z",
          windows: [
            { id: "5h", label: "5h", usedPercent: 40, resetsAt: "2026-12-13T02:30:00.000Z" },
          ],
        }),
      });
      currentNow = Date.parse("2026-12-13T00:30:00.000Z");
      store.recordRunObservation({
        provider: "anthropic",
        accountId: "conn-burn",
        companySlug: "acme",
        snapshot: runSnapshot({
          provider: "anthropic",
          observedAt: "2026-12-13T00:30:00.000Z",
          windows: [
            { id: "5h", label: "5h", usedPercent: 70, resetsAt: "2026-12-13T02:30:00.000Z" },
          ],
        }),
      });

      const hold = evaluatePreemptiveQuotaHold({
        provider: "anthropic",
        accountId: "conn-burn",
        companySlug: "acme",
        now: new Date(currentNow),
        store,
      });
      expect(hold).not.toBeNull();
      expect(hold!.reason).toBe("projected_runout");
      expect(hold!.usedPercent).toBe(70);
      expect(hold!.projectedUsedPercentAtReset).toBeGreaterThan(100);
      expect(hold!.resetAt.toISOString()).toBe("2026-12-13T02:30:00.000Z");
    });

    it("does not trigger once reset has passed", () => {
      const now = Date.parse("2026-12-13T06:00:00.000Z");
      const store = createAiUsageStore({ now: () => now });
      store.recordRunObservation({
        provider: "openai",
        accountId: "conn-past",
        companySlug: "acme",
        snapshot: runSnapshot({
          provider: "openai",
          observedAt: "2026-12-13T05:55:00.000Z",
          windows: [
            { id: "5h", label: "5h", usedPercent: 95, resetsAt: "2026-12-13T05:00:00.000Z" },
          ],
        }),
      });

      expect(evaluatePreemptiveQuotaHold({
        provider: "openai",
        accountId: "conn-past",
        companySlug: "acme",
        now: new Date(now),
        store,
      })).toBeNull();
    });

    it("reads threshold override cleanly", () => {
      expect(getPreemptiveQuotaHoldThresholdPercent(85)).toBe(85);
      expect(getPreemptiveQuotaHoldThresholdPercent()).toBe(90);
    });
  });

  describe("createQuotaHoldNoticeDeduplicator (APP-1003)", () => {
    it("emits exactly one notice per (accountId, windowId, resetAt) and allows distinct windows or next reset", () => {
      const dedup = createQuotaHoldNoticeDeduplicator();
      const nowMs = Date.parse("2026-12-13T01:00:00.000Z");
      const resetAt = "2026-12-13T05:00:00.000Z";

      expect(dedup.claim({ companyId: "co-1", accountId: "conn-1", windowId: "5h", resetAt, nowMs })).toBe(true);
      // Subsequent holds for the same tuple across other agents are deduplicated.
      expect(dedup.claim({ companyId: "co-1", accountId: "conn-1", windowId: "5h", resetAt, nowMs: nowMs + 1000 })).toBe(false);
      expect(dedup.claim({ companyId: "co-1", accountId: "conn-1", windowId: "5h", resetAt: new Date(resetAt), nowMs: nowMs + 2000 })).toBe(false);

      // Different window on same account gets its own notice.
      expect(dedup.claim({ companyId: "co-1", accountId: "conn-1", windowId: "7d", resetAt: "2026-12-19T00:00:00.000Z", nowMs })).toBe(true);

      // Next reset cycle on same account & window gets a new notice.
      expect(dedup.claim({ companyId: "co-1", accountId: "conn-1", windowId: "5h", resetAt: "2026-12-13T10:00:00.000Z", nowMs: Date.parse("2026-12-13T06:00:00.000Z") })).toBe(true);

      expect(quotaHoldNoticeKey({ accountId: "conn-1", windowId: "5h", resetAt })).toBe("conn-1:5h:2026-12-13T05:00:00.000Z");
    });
  });
});

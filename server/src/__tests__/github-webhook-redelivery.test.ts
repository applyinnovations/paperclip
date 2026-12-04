import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GITHUB_DELIVERY_RETENTION_MS,
  createGitHubWebhookRecoveryScheduler,
  createGitHubWebhookRedelivery,
  selectRedeliveries,
  type GitHubHookDelivery,
  type GitHubWebhookRedeliverySweep,
} from "../services/github-webhook-redelivery.js";

const NOW = new Date("2026-12-04T12:00:00Z");
const INSTALLATION = "77";
let nextId = 1;
const at = (msAgo: number) => new Date(NOW.getTime() - msAgo).toISOString();
const attempt = (guid: string, status_code: number, extra: Partial<GitHubHookDelivery> = {}): GitHubHookDelivery => ({
  id: nextId++, guid, delivered_at: at(60_000), redelivery: false, status_code, event: "push", installation_id: 77, ...extra,
});

describe("selectRedeliveries", () => {
  it("redelivers each failed GUID once, from its latest attempt, and never one that succeeded", () => {
    const deliveries = [
      attempt("down", 500, { delivered_at: at(120_000) }),
      attempt("down", 502, { redelivery: true }),
      attempt("timeout", 0),
      attempt("throttled", 429),
      attempt("recovered", 500, { delivered_at: at(120_000) }),
      attempt("recovered", 200, { redelivery: true }),
      attempt("fine", 200),
    ];
    const { redeliver, exhausted } = selectRedeliveries(deliveries, { now: NOW, installationId: INSTALLATION });
    expect(redeliver.map((d) => [d.guid, d.status_code])).toEqual([["down", 502], ["timeout", 0], ["throttled", 429]]);
    expect(exhausted).toEqual([]);
  });

  it("leaves rejections, other installations and expired deliveries alone, and stops after the redelivery cap", () => {
    const deliveries = [
      attempt("bad-signature", 400),
      attempt("not-ours", 500, { installation_id: 99 }),
      attempt("too-old", 500, { delivered_at: at(GITHUB_DELIVERY_RETENTION_MS + 1) }),
      attempt("stuck", 500, { delivered_at: at(240_000) }),
      ...[1, 2, 3].map(() => attempt("stuck", 500, { redelivery: true })),
      attempt("app-level", 503, { installation_id: null }),
    ];
    const { redeliver, exhausted } = selectRedeliveries(deliveries, { now: NOW, installationId: INSTALLATION });
    expect(redeliver.map((d) => d.guid)).toEqual(["app-level"]);
    expect(exhausted).toEqual(["stuck"]);
  });
});

describe("createGitHubWebhookRedelivery", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const company = "11111111-1111-4111-8111-111111111111";
  const file = (webhookSecretFile: string | null) => () => JSON.stringify({ apps: [{
    companyId: company, appId: "5", installationId: INSTALLATION, privateKeyFile: "/keys/a.pem",
    ...(webhookSecretFile ? { webhookSecretFile } : {}),
  }] });

  it("pages newest first until GitHub's retention horizon, then redelivers what failed", async () => {
    const calls: string[] = [];
    const pages: Record<string, { items: GitHubHookDelivery[]; next?: string }> = {
      "": { items: [attempt("p1-ok", 200), attempt("p1-down", 500)], next: "v1_2" },
      v1_2: { items: [attempt("p2-down", 0, { delivered_at: at(GITHUB_DELIVERY_RETENTION_MS + 5) })], next: "v1_3" },
      v1_3: { items: [attempt("never-read", 500)] },
    };
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const parsed = new URL(url);
      calls.push(`${init.method} ${parsed.pathname}${parsed.search}`);
      if (init.method === "POST") return new Response(null, { status: 202 });
      const page = pages[parsed.searchParams.get("cursor") ?? ""]!;
      const headers = page.next
        ? { link: `<https://api.github.com/app/hook/deliveries?per_page=100&cursor=${page.next}>; rel="next"` }
        : undefined;
      return new Response(JSON.stringify(page.items), { status: 200, headers });
    }) as typeof fetch;
    const recovery = createGitHubWebhookRedelivery({
      healthy: async () => true, env: { PAPERCLIP_GITHUB_APPS_FILE: "/etc/apps.json" }, readConfigFile: file("/secrets/a"),
      readPrivateKey: async () => pem, fetchImpl, now: () => NOW,
    });
    const result = await recovery.sweep();
    expect(result).toMatchObject({ status: "swept", apps: [{ appId: "5", redelivered: ["p1-down"], complete: true, error: null }] });
    // The second page reaches past the horizon, so the third is never read.
    expect(calls.filter((c) => c.startsWith("GET"))).toEqual([
      "GET /app/hook/deliveries?per_page=100",
      "GET /app/hook/deliveries?per_page=100&cursor=v1_2",
    ]);
    expect(calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
  });

  it("does nothing without an App that delivers webhooks here, or while Paperclip is unhealthy", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const base = { env: { PAPERCLIP_GITHUB_APPS_FILE: "/etc/apps.json" }, readPrivateKey: async () => pem, fetchImpl };
    await expect(createGitHubWebhookRedelivery({ ...base, healthy: async () => true, readConfigFile: file(null) }).sweep())
      .resolves.toEqual({ status: "not_configured" });
    await expect(createGitHubWebhookRedelivery({ ...base, healthy: async () => { throw new Error("db down"); }, readConfigFile: file("/s") }).sweep())
      .resolves.toEqual({ status: "unhealthy" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports a GitHub error without its body", async () => {
    const fetchImpl = (async () => new Response("secret-ish body", { status: 401 })) as unknown as typeof fetch;
    const result = await createGitHubWebhookRedelivery({
      healthy: async () => true, env: { PAPERCLIP_GITHUB_APPS_FILE: "/etc/apps.json" }, readConfigFile: file("/s"),
      readPrivateKey: async () => pem, fetchImpl,
    }).sweep();
    expect(result).toMatchObject({ status: "swept", apps: [{ error: "GitHub answered GET /app/hook/deliveries with HTTP 401" }] });
    expect(JSON.stringify(result)).not.toContain("secret-ish");
  });
});

describe("createGitHubWebhookRecoveryScheduler", () => {
  afterEach(() => vi.useRealTimers());
  const logger = { info: vi.fn(), warn: vi.fn() };
  const swept = (redelivered: string[]): GitHubWebhookRedeliverySweep =>
    ({ status: "swept", apps: [{ appId: "5", redelivered, exhausted: [], complete: true, error: null }] });

  it("sweeps on startup, backs off while unhealthy, follows up a redelivery, then falls back to the period", async () => {
    vi.useFakeTimers();
    const results: GitHubWebhookRedeliverySweep[] = [{ status: "unhealthy" }, { status: "unhealthy" }, swept(["g"]), swept([])];
    const sweep = vi.fn(async () => results.shift() ?? swept([]));
    const scheduler = createGitHubWebhookRecoveryScheduler({
      sweep, logger, startupDelayMs: 10, periodMs: 100_000, unhealthyBackoffMs: [20, 40], followUpMs: 50,
    });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(sweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20);
    expect(sweep).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(40);
    expect(sweep).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(50);
    expect(sweep).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(99_000);
    expect(sweep).toHaveBeenCalledTimes(4);
    scheduler.stop();
  });

  it("brings the next sweep forward when a failure is reported, without stacking timers", async () => {
    vi.useFakeTimers();
    const sweep = vi.fn(async () => swept([]));
    const scheduler = createGitHubWebhookRecoveryScheduler({
      sweep, logger, startupDelayMs: 100_000, periodMs: 100_000, unhealthyBackoffMs: [30],
    });
    scheduler.start();
    scheduler.requestSweep();
    scheduler.requestSweep();
    await vi.advanceTimersByTimeAsync(30);
    expect(sweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(99_000);
    expect(sweep).toHaveBeenCalledTimes(1);
    scheduler.stop();
    scheduler.requestSweep();
    await vi.advanceTimersByTimeAsync(200_000);
    expect(sweep).toHaveBeenCalledTimes(1);
  });
});

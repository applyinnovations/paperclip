import { readFile } from "node:fs/promises";
import { githubAppJwt } from "./chat-github-client.js";
import { readGitHubAppsConfig, type GitHubAppInstallationConfig, type GitHubAppsConfigResult } from "./github-app-config.js";

/**
 * Recovers GitHub App webhook deliveries that Paperclip failed while it was unhealthy.
 *
 * GitHub does not retry a failed delivery. When Paperclip answers a delivery with a 5xx (for
 * example `insert into "plugin_webhook_deliveries"` failing during a database outage) or does
 * not answer at all, GitHub records the attempt as failed and keeps it for three days. A
 * `push` delivery lost this way leaves the update `attempted` forever, so the approval gate
 * can never confirm the head.
 *
 * A sweep lists each configured App's recent deliveries (`GET /app/hook/deliveries`) and asks
 * GitHub to redeliver (`POST /app/hook/deliveries/{id}/attempts`) every delivery whose
 * attempts all failed because Paperclip was unavailable. The redelivery reaches the plugin's
 * webhook endpoint again, signed by GitHub, so it goes through the same HMAC verification as
 * the original: nothing here confirms a push by itself, and only a verified delivery does.
 *
 * Deliveries are deduplicated by GitHub's delivery GUID (`X-GitHub-Delivery`, shared by a
 * delivery and all its redeliveries): a GUID with any successful attempt is never redelivered,
 * a GUID is redelivered at most once per sweep, and at most `maxRedeliveries` times in total
 * (counted from GitHub's own record, so the cap survives restarts). A sweep does nothing while
 * the database is unreachable, so it never spends attempts on a Paperclip that would fail them.
 *
 * Sweeps run on startup, after a GitHub delivery or push report fails on this server, and
 * periodically as a safety net. See doc/connections/GITHUB.md "Recovering lost deliveries".
 */

/** How long GitHub keeps a webhook delivery that can still be redelivered. */
export const GITHUB_DELIVERY_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_REDELIVERIES = 3;
const DEFAULT_MAX_PAGES = 30;
const PAGE_SIZE = 100;
const REQUEST_TIMEOUT_MS = 20_000;

export type GitHubHookDelivery = {
  id: number;
  guid: string;
  delivered_at: string;
  redelivery: boolean;
  status_code: number;
  event: string;
  action?: string | null;
  installation_id?: number | null;
};

export type GitHubWebhookRedeliverySweep =
  | { status: "not_configured" }
  | { status: "unhealthy" }
  | {
      status: "swept";
      apps: Array<{
        appId: string;
        /** Delivery GUIDs whose redelivery GitHub accepted in this sweep. */
        redelivered: string[];
        /** GUIDs still failed after `maxRedeliveries` redeliveries; left for an operator. */
        exhausted: string[];
        /** True when the listing reached the retention horizon (or the end) within the page cap. */
        complete: boolean;
        error: string | null;
      }>;
    };

/** A delivery Paperclip failed because it was unavailable: no answer, or a server error. */
export function isUnavailableFailure(statusCode: number): boolean {
  return statusCode === 0 || statusCode === 429 || statusCode >= 500;
}

/**
 * The deliveries to redeliver, at most one per GUID: the latest attempt of each GUID that has
 * never succeeded, whose latest attempt failed because Paperclip was unavailable, that is still
 * within GitHub's retention, and that has not used up its redeliveries.
 */
export function selectRedeliveries(
  deliveries: readonly GitHubHookDelivery[],
  options: { now: Date; installationId: string; maxRedeliveries?: number },
): { redeliver: GitHubHookDelivery[]; exhausted: string[] } {
  const maxRedeliveries = options.maxRedeliveries ?? DEFAULT_MAX_REDELIVERIES;
  const horizon = options.now.getTime() - GITHUB_DELIVERY_RETENTION_MS;
  const byGuid = new Map<string, GitHubHookDelivery[]>();
  for (const delivery of deliveries) {
    if (!delivery.guid) continue;
    const list = byGuid.get(delivery.guid) ?? [];
    list.push(delivery);
    byGuid.set(delivery.guid, list);
  }
  const redeliver: GitHubHookDelivery[] = [];
  const exhausted: string[] = [];
  for (const [guid, attempts] of byGuid) {
    if (attempts.some((attempt) => attempt.status_code >= 200 && attempt.status_code < 300)) continue;
    const ordered = [...attempts].sort((a, b) => Date.parse(a.delivered_at) - Date.parse(b.delivered_at) || a.id - b.id);
    const first = ordered[0]!;
    const latest = ordered.at(-1)!;
    if (Date.parse(first.delivered_at) < horizon) continue;
    if (latest.installation_id != null && String(latest.installation_id) !== options.installationId) continue;
    if (!isUnavailableFailure(latest.status_code)) continue;
    if (ordered.filter((attempt) => attempt.redelivery).length >= maxRedeliveries) {
      exhausted.push(guid);
      continue;
    }
    redeliver.push(latest);
  }
  return { redeliver, exhausted };
}

function nextPagePath(link: string | null): string | null {
  if (!link) return null;
  for (const part of link.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (!match) continue;
    let url: URL;
    try { url = new URL(match[1]!); } catch { return null; }
    if (url.origin !== "https://api.github.com" || url.pathname !== "/app/hook/deliveries") return null;
    return `${url.pathname}${url.search}`;
  }
  return null;
}

export function createGitHubWebhookRedelivery(deps: {
  /** True when Paperclip can record deliveries again (the database answers). */
  healthy: () => Promise<boolean>;
  env?: NodeJS.ProcessEnv;
  readConfig?: () => GitHubAppsConfigResult;
  readConfigFile?: (path: string) => string;
  readPrivateKey?: (path: string) => Promise<string>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  maxRedeliveries?: number;
  maxPages?: number;
}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());
  const readPrivateKey = deps.readPrivateKey ?? ((path: string) => readFile(path, "utf8"));
  const readConfig = deps.readConfig ?? (() => readGitHubAppsConfig(deps.env ?? process.env, deps.readConfigFile));
  const maxPages = deps.maxPages ?? DEFAULT_MAX_PAGES;

  async function request(jwt: string, path: string, method: "GET" | "POST") {
    const response = await fetchImpl(`https://api.github.com${path}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        authorization: `Bearer ${jwt}`,
      },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      // Never surface provider bodies: they are not needed and may echo request data.
      throw new Error(`GitHub answered ${method} ${path.split("?")[0]} with HTTP ${response.status}`);
    }
    return response;
  }

  async function sweepApp(app: GitHubAppInstallationConfig) {
    const result = { appId: app.appId, redelivered: [] as string[], exhausted: [] as string[], complete: false, error: null as string | null };
    try {
      const jwt = githubAppJwt(app.appId, await readPrivateKey(app.privateKeyFile), now());
      const horizon = now().getTime() - GITHUB_DELIVERY_RETENTION_MS;
      const deliveries: GitHubHookDelivery[] = [];
      let path: string | null = `/app/hook/deliveries?per_page=${PAGE_SIZE}`;
      for (let page = 0; path && page < maxPages; page++) {
        const response = await request(jwt, path, "GET");
        const items = await response.json() as unknown;
        if (!Array.isArray(items)) throw new Error("GitHub returned an invalid delivery list");
        deliveries.push(...(items as GitHubHookDelivery[]));
        // Newest first: once a page reaches past GitHub's retention there is nothing older to redeliver.
        const oldest = items.at(-1) as GitHubHookDelivery | undefined;
        path = oldest && Date.parse(oldest.delivered_at) >= horizon ? nextPagePath(response.headers.get("link")) : null;
        if (!path) result.complete = true;
      }
      const selected = selectRedeliveries(deliveries, {
        now: now(), installationId: app.installationId, maxRedeliveries: deps.maxRedeliveries,
      });
      result.exhausted = selected.exhausted;
      for (const delivery of selected.redeliver) {
        if (!Number.isSafeInteger(delivery.id) || delivery.id <= 0) continue;
        await request(jwt, `/app/hook/deliveries/${delivery.id}/attempts`, "POST");
        result.redelivered.push(delivery.guid);
      }
    } catch (error) {
      result.error = error instanceof Error ? error.message : "GitHub delivery recovery failed";
    }
    return result;
  }

  return {
    async sweep(): Promise<GitHubWebhookRedeliverySweep> {
      const config = readConfig();
      // Only Apps whose webhooks Paperclip verifies (the per-company file form) deliver here.
      const apps = config.status === "enabled" ? config.config.apps.filter((app) => app.webhookSecretFile) : [];
      if (apps.length === 0) return { status: "not_configured" };
      let healthy = false;
      try { healthy = await deps.healthy(); } catch { healthy = false; }
      if (!healthy) return { status: "unhealthy" };
      const results = [];
      for (const app of apps) results.push(await sweepApp(app));
      return { status: "swept", apps: results };
    },
  };
}

type Logger = {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
};

/** Sweep schedule: on startup, on a reported failure (with backoff until healthy), and periodically. */
export function createGitHubWebhookRecoveryScheduler(deps: {
  sweep: () => Promise<GitHubWebhookRedeliverySweep>;
  logger: Logger;
  startupDelayMs?: number;
  periodMs?: number;
  /** Delays after a failure while Paperclip is still unhealthy; the last one repeats. */
  unhealthyBackoffMs?: readonly number[];
  /** Delay before checking whether GitHub's redelivery reached a healthy Paperclip. */
  followUpMs?: number;
}) {
  const startupDelayMs = deps.startupDelayMs ?? 30_000;
  const periodMs = deps.periodMs ?? 60 * 60_000;
  const backoff = deps.unhealthyBackoffMs ?? [30_000, 60_000, 120_000, 300_000, 900_000];
  const followUpMs = deps.followUpMs ?? 120_000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let dueAt = Number.POSITIVE_INFINITY;
  let running: Promise<void> | null = null;
  let unhealthyStreak = 0;
  let stopped = true;

  function schedule(delayMs: number) {
    if (stopped) return;
    const at = Date.now() + delayMs;
    if (timer && at >= dueAt) return;
    if (timer) clearTimeout(timer);
    dueAt = at;
    timer = setTimeout(() => {
      timer = null;
      dueAt = Number.POSITIVE_INFINITY;
      void run();
    }, delayMs);
    timer.unref?.();
  }

  async function run() {
    if (running) return running;
    running = (async () => {
      let next = periodMs;
      try {
        const result = await deps.sweep();
        if (result.status === "unhealthy") {
          next = backoff[Math.min(unhealthyStreak, backoff.length - 1)]!;
          unhealthyStreak += 1;
        } else {
          unhealthyStreak = 0;
          if (result.status === "swept") {
            const redelivered = result.apps.reduce((sum, app) => sum + app.redelivered.length, 0);
            for (const app of result.apps) {
              if (app.redelivered.length > 0 || app.exhausted.length > 0 || app.error) {
                (app.error ? deps.logger.warn : deps.logger.info)(
                  { appId: app.appId, redelivered: app.redelivered, exhausted: app.exhausted, complete: app.complete, error: app.error },
                  "GitHub webhook delivery recovery sweep",
                );
              }
            }
            // Check back soon: a redelivery that failed again is retried (up to its cap).
            if (redelivered > 0) next = followUpMs;
          }
        }
      } catch (error) {
        deps.logger.warn({ error: error instanceof Error ? error.message : String(error) }, "GitHub webhook delivery recovery sweep failed");
      } finally {
        running = null;
      }
      schedule(next);
    })();
    return running;
  }

  return {
    start() {
      stopped = false;
      schedule(startupDelayMs);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      dueAt = Number.POSITIVE_INFINITY;
    },
    /** A GitHub delivery or push report just failed here: sweep once Paperclip is healthy again. */
    requestSweep() {
      schedule(backoff[0]!);
    },
    /** Run a sweep now (tests and operators). */
    runNow: run,
  };
}

let activeScheduler: ReturnType<typeof createGitHubWebhookRecoveryScheduler> | null = null;

export function setGitHubWebhookRecoveryScheduler(scheduler: ReturnType<typeof createGitHubWebhookRecoveryScheduler> | null) {
  activeScheduler = scheduler;
}

/**
 * Called where a GitHub delivery or a run's push report failed with a server error. Cheap and
 * safe to call while the database is down; does nothing when recovery is not running.
 */
export function requestGitHubWebhookRecovery() {
  activeScheduler?.requestSweep();
}

/**
 * A plugin webhook delivery failed on this server. When it came from a GitHub App, GitHub will
 * not retry it, so schedule a recovery sweep (APP-3026).
 */
export function noteGitHubDeliveryFailure(headers: Record<string, string | string[] | undefined>) {
  const targetType = headers["x-github-hook-installation-target-type"];
  if ((Array.isArray(targetType) ? targetType[0] : targetType) === "integration") requestGitHubWebhookRecovery();
}

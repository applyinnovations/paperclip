import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import {
  PROVIDER_RATE_LIMITS_SCHEMA, type ProviderRateLimitSnapshot, type ProviderRateLimitWindow,
} from "../provider-rate-limits.js";
import { MAX_REFUSAL_RETRY_AFTER_SECONDS } from "./antigravity-swarm-guard.js";
import { jsonRecord } from "./antigravity-acp-connection.js";
import { antigravityNativeDistributionSpec } from "./antigravity-installation.js";
import { antigravityPrivateEnvironment, checkAntigravityPrivateHome, retireAntigravityProcess } from "./antigravity-process.js";
import { verifyNativeAcpxInstallation } from "./installation-integrity.js";

const MAX_OUTPUT_BYTES = 64 * 1024;
const CACHE_MS = 5 * 60_000;
// Keep time for process-group retirement before the sidecar deadline.
const COMMAND_TIMEOUT_MS = 5_000;
const BUCKETS = {
  "gemini-5h": ["Gemini", "5h", 300],
  "gemini-weekly": ["Gemini", "weekly", 10_080],
  "3p-5h": ["Claude and GPT", "5h", 300],
  "3p-weekly": ["Claude and GPT", "weekly", 10_080],
} as const;

function resetTime(bucket: Record<string, unknown>, observedAt: string): string | null {
  if (bucket.reset_time != null) {
    if (typeof bucket.reset_time !== "string"
      || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(bucket.reset_time)) return null;
    const time = Date.parse(bucket.reset_time);
    // An unused window may have the Unix epoch as a placeholder.
    return time > 0 ? new Date(time).toISOString() : null;
  }
  const seconds = bucket.reset_in_seconds;
  return typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 7 * 86400
    ? new Date(Date.parse(observedAt) + seconds * 1000).toISOString() : null;
}

/** agy 1.5.30 usage --json. Accept only known model groups and periods. No
 * untrusted labels, user identifiers, payment data or provider errors leave here. */
export function antigravityQuotaSnapshot(value: unknown, observedAt: string): ProviderRateLimitSnapshot | null {
  const result = jsonRecord(value);
  const command = jsonRecord(result.command);
  const groups = jsonRecord(command.data).groups;
  if (result.status !== "SUCCESS" || result.num_turns !== 0 || command.name !== "usage"
    || !Array.isArray(groups) || groups.length > 16) return null;
  const windows = new Map<string, ProviderRateLimitWindow>();
  for (const group of groups) {
    const buckets = jsonRecord(group).buckets;
    if (!Array.isArray(buckets) || buckets.length > 32) return null;
    for (const entry of buckets) {
      const bucket = jsonRecord(entry);
      if (typeof bucket.id !== "string" || !Object.hasOwn(BUCKETS, bucket.id)) continue;
      const [models, period, windowMinutes] = BUCKETS[bucket.id as keyof typeof BUCKETS];
      const id = `google.${bucket.id}`;
      if (windows.has(id) || bucket.window !== period
        || (bucket.disabled != null && typeof bucket.disabled !== "boolean")) return null;
      const disabled = bucket.disabled === true;
      const fraction = bucket.remaining_fraction;
      const amount = bucket.remaining_amount;
      const label = `${models} · ${period}`;
      if (!disabled && ((fraction != null && (typeof fraction !== "number" || !(fraction >= 0 && fraction <= 1)))
        || (amount != null && (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0)))) return null;
      windows.set(id, {
        id, label, shortLabel: label, windowMinutes, observedAt, status: null,
        disabled, resetsAt: resetTime(bucket, observedAt),
        usedPercent: !disabled && typeof fraction === "number" ? 100 * (1 - fraction) : null,
        remainingAmount: !disabled && typeof amount === "number" ? amount : null,
      });
    }
  }
  if (!windows.size) return null;
  return { schema: PROVIDER_RATE_LIMITS_SCHEMA, provider: "google", observedAt,
    credits: null, limitReached: null, windows: [...windows.values()] };
}

export function geminiRefusalRetrySeconds(snapshot: ProviderRateLimitSnapshot | null, now = Date.now()): number | undefined {
  if (snapshot?.provider !== "google") return undefined;
  let earliest = Infinity;
  for (const window of snapshot.windows) {
    if (window.disabled || !window.id.startsWith("google.gemini-")) continue;
    const reached = snapshot.limitReached?.windowId === window.id ? snapshot.limitReached : null;
    if (!reached && (window.usedPercent ?? 0) < 99.9) continue;
    const reset = Date.parse(window.resetsAt ?? reached?.resetsAt ?? "");
    if (reset > now) earliest = Math.min(earliest, reset);
  }
  return Number.isFinite(earliest)
    ? Math.min(MAX_REFUSAL_RETRY_AFTER_SECONDS, Math.ceil((earliest - now) / 1000))
    : undefined;
}

type Reading = { snapshot: ProviderRateLimitSnapshot | null; retryMs?: number; stop?: boolean };

/** One prompt-free read. agy usage resolves $HOME/.gemini, ignoring GEMINI_HOME
 * and lacking ACP's --gemini-dir flag. Point a private, transient HOME at the
 * live sandbox profile. No credential is read, copied or exported by this reader. */
async function queryQuota(home: string, signal: AbortSignal): Promise<Reading> {
  signal.throwIfAborted();
  const environment = await antigravityPrivateEnvironment(home);
  await checkAntigravityPrivateHome(join(home, "antigravity-cli"));
  const installation = await verifyNativeAcpxInstallation({
    ...antigravityNativeDistributionSpec(), fixedArguments: ["usage", "--json"],
  });
  signal.throwIfAborted();
  const temporary = await mkdtemp(join(home, "tmp", "usage-"));
  try {
    await symlink(home, join(temporary, ".gemini"), "dir");
    const lease = await installation.openCommand({ signal });
    try {
      signal.throwIfAborted();
      const child = lease.spawn([], {
        cwd: temporary, stdio: "pipe", detached: true, env: { ...environment, HOME: temporary },
      }) as ChildProcessWithoutNullStreams;
      const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
      try {
        const output = await boundedOutput(child, signal);
        if (!output || signal.aborted) return { snapshot: null };
        const { stdout, stderr, code } = output;
        let parsed: unknown;
        try { parsed = JSON.parse(stdout); } catch { /* no raw error reaches the caller */ }
        const error = jsonRecord(jsonRecord(parsed).error);
        if (code !== 0 || jsonRecord(parsed).status !== "SUCCESS") {
          const reason = [stderr, jsonRecord(parsed).status, error.code, error.message].join(" ");
          if (/sign[ -]?in|not signed in|unauthenticated|unauthorized|authentication[ _](?:failed|required)|permission[ _]denied|invalid_grant|\b40[13]\b/i.test(reason)) {
            return { snapshot: null, stop: true };
          }
          const retry = error.retry_after_seconds ?? /retry-after:\s*(\d+)/i.exec(stderr)?.[1];
          return { snapshot: null, retryMs: retry && /^\d+$/.test(String(retry)) ? Number(retry) * 1000 : undefined };
        }
        return { snapshot: antigravityQuotaSnapshot(parsed, new Date().toISOString()) };
      } finally {
        await retireAntigravityProcess(child, closed);
      }
    } finally {
      await lease.close();
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function boundedOutput(child: ChildProcessWithoutNullStreams, signal: AbortSignal) {
  return new Promise<{ stdout: string; stderr: string; code: number | null } | null>(resolve => {
    let bytes = 0;
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    const stop = () => resolve(null);
    const append = (stream: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) stop();
      else stream.push(chunk);
    };
    child.stdout.on("data", append(stdout));
    child.stderr.on("data", append(stderr));
    child.once("error", stop);
    child.stdin.on("error", stop);
    child.once("close", code => {
      signal.removeEventListener("abort", stop);
      resolve({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), code });
    });
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    child.stdin.end();
  });
}

/** Created only after ACP admission. The credential lease is retained until
 * the last in-flight read finishes. No retries, background polling or turns. */
export function createAntigravityQuotaReader(home: string | undefined, exited: Promise<void>) {
  const lifetime = new AbortController();
  void exited.then(() => lifetime.abort());
  let pending: Promise<ProviderRateLimitSnapshot | null> | null = null;
  let cached: ProviderRateLimitSnapshot | null = null;
  let nextRead = 0;
  return {
    async read(signal: AbortSignal): Promise<ProviderRateLimitSnapshot | null> {
      if (!home || lifetime.signal.aborted || signal.aborted) return null;
      if (pending) return pending;
      if (Date.now() < nextRead) return cached;
      const combined = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(COMMAND_TIMEOUT_MS)]);
      pending = queryQuota(home, combined)
        .catch((): Reading => ({ snapshot: null }))
        .then(({ snapshot, stop, retryMs }) => {
          if (stop) lifetime.abort();
          nextRead = Date.now() + Math.max(CACHE_MS, retryMs ?? 0);
          cached = combined.aborted ? null : snapshot;
          return cached;
        })
        .finally(() => { pending = null; });
      return pending;
    },
    async close() {
      lifetime.abort();
      await pending;
      cached = null;
    },
  };
}

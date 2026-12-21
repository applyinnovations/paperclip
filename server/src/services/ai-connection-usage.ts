import {
  boundlessApiOrigin,
  isPassiveOnlyAiUsageProvider,
  supportsAiConnectionUsage,
  type AiConnectionMetadata,
  type ProviderRateLimitSnapshot,
  type AiConnectionUsage,
  type AiConnectionUsageLastGood,
  type AiConnectionUsageLimit,
  type AiConnectionUsageOverage,
} from "@paperclipai/shared";
import { parseGrokAuthPayload } from "@paperclipai/adapter-grok-local/server";

type Observation = Pick<AiConnectionUsage, "source" | "planType" | "limits" | "overage">;
type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : {};
const number = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const signedNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const bool = (value: unknown): boolean | null => typeof value === "boolean" ? value : null;
const string = (value: unknown): string | null => typeof value === "string" && value.length > 0 ? value : null;
// Grok's Cent messages use proto3 JSON: a present {} means zero; an absent
// message remains unknown. Other missing scalars (including percentages) do not.
const amount = (value: unknown): number | null => {
  if (value != null && typeof value === "object" && !Array.isArray(value)) {
    return Object.keys(value).length === 0 ? 0 : number(object(value).val);
  }
  return number(value);
};
function timestamp(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const date = new Date(typeof value === "number" ? value * 1000 : value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function limit(input: Partial<AiConnectionUsageLimit> & Pick<AiConnectionUsageLimit, "id" | "label">): AiConnectionUsageLimit {
  const usedPercent = input.usedPercent ?? (
    input.used != null && input.limit != null && input.limit > 0 ? input.used / input.limit * 100 : null
  );
  return {
    scope: null, windowDurationSeconds: null, resetsAt: null,
    used: null, limit: null, remaining: null, unit: null, allowed: null,
    ...input,
    // Provider percentages are percentages, including values below 1 and above 100.
    usedPercent,
    remainingPercent: usedPercent == null ? null : Math.max(0, 100 - usedPercent),
    limitReached: input.limitReached ?? (usedPercent != null ? usedPercent >= 100
      : input.used != null && input.limit != null ? input.used >= input.limit : null),
  };
}

function overage(input: Partial<AiConnectionUsageOverage>): AiConnectionUsageOverage {
  return {
    enabled: null, available: null, unlimited: null, used: null,
    limit: null, remaining: null, balance: null, unit: null, ...input,
  };
}

export interface UsageCheckDiagnostics {
  httpStatus?: number | null;
  retryAfterMs?: number | null;
  causeName?: string | null;
  causeCode?: string | null;
}

// Both fields can contain arbitrary provider text. Only emit known constants.
const safeNames = new Set(["Error", "TypeError", "SyntaxError", "RangeError", "TimeoutError", "AbortError", "AggregateError"]);
const safeCodes = new Set([
  "ABORT_ERR", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH",
  "EPIPE", "ENOTFOUND", "EAI_AGAIN", "EACCES", "ENOENT", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET", "CERT_HAS_EXPIRED",
]);

export function usageErrorDiagnostics(error: unknown) {
  const { name, code, cause } = object(error);
  // Node fetch wraps network errors in a TypeError.
  const causeCode = [code, object(cause).code].find((value): value is string =>
    typeof value === "string" && safeCodes.has(value));
  return { causeName: typeof name === "string" && safeNames.has(name) ? name : null, causeCode: causeCode ?? null };
}

class ProbeFailure extends Error {
  constructor(
    readonly code: NonNullable<AiConnectionUsage["errorCode"]>,
    readonly retryAfterMs: number | null = null,
    readonly httpStatus: number | null = null,
  ) { super(code); }
}

/** Reads `Retry-After` as delta-seconds or an HTTP-date; null when absent or unusable. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  const raw = value?.trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

async function readJsonBody(response: Response): Promise<ObjectValue> {
  // Provider errors and raw responses must never be returned to the caller.
  const reader = response.body?.getReader();
  if (!reader) throw new ProbeFailure("invalid_response");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 256 * 1024) throw new ProbeFailure("invalid_response");
      chunks.push(value);
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) throw new ProbeFailure("invalid_response");
    return parsed as ObjectValue;
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error instanceof ProbeFailure ? error : new ProbeFailure("invalid_response");
  } finally {
    reader.releaseLock();
  }
}

export async function readUsage(url: string, headers: Record<string, string>, request: typeof fetch): Promise<ObjectValue> {
  // Fixed origins, no redirects, and a deadline covering headers AND response bytes.
  const response = await request(url, {
    headers, redirect: "error", signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    // 429 throttles this check only; it says nothing about the account's own limits.
    if (response.status === 429) throw new ProbeFailure("rate_limited", parseRetryAfter(response.headers.get("retry-after")), response.status);
    throw new ProbeFailure(response.status === 401 ? "authentication_required"
      : response.status === 403 ? "permission_denied" : "provider_unavailable", null, response.status);
  }
  return readJsonBody(response);
}

function parseCredential(credential: string): ObjectValue {
  try { return object(JSON.parse(credential)); }
  catch { throw new ProbeFailure("authentication_required"); }
}

function requireToken(value: unknown): string {
  const token = string(value);
  if (!token?.trim()) throw new ProbeFailure("authentication_required");
  return token;
}

async function grok(credential: string, request: typeof fetch): Promise<Observation> {
  const payload = parseGrokAuthPayload(parseCredential(credential));
  const body = await readUsage("https://cli-chat-proxy.grok.com/v1/billing?format=credits", {
    Authorization: `Bearer ${requireToken(payload?.value.key)}`,
    "x-xai-token-auth": "xai-grok-cli", Accept: "application/json",
  }, request);
  const config = object(body.config);
  const period = object(config.currentPeriod);
  const start = timestamp(period.start ?? config.billingPeriodStart);
  const end = timestamp(period.end ?? config.billingPeriodEnd);
  const duration = start && end ? (Date.parse(end) - Date.parse(start)) / 1000 : null;
  const used = amount(config.used);
  const cap = amount(config.monthlyLimit);
  const usedPercent = number(config.creditUsagePercent);
  // Do not derive included-plan consumption from the separate on-demand pool.
  const limits = [limit({ id: "grok_credits", label: "Grok plan credits",
    usedPercent, used, limit: cap, remaining: cap == null || used == null ? null : Math.max(0, cap - used),
    unit: "cents", resetsAt: end, windowDurationSeconds: duration != null && duration > 0 ? duration : null,
  })];
  const extraUsed = amount(config.onDemandUsed);
  const extraCap = amount(config.onDemandCap);
  const remaining = extraUsed == null || extraCap == null ? null : Math.max(0, extraCap - extraUsed);
  const enabled = bool(body.on_demand_enabled ?? body.onDemandEnabled);
  const prepaidBalance = amount(config.prepaidBalance);
  const extra = enabled == null && extraUsed == null && extraCap == null && prepaidBalance == null ? null
    : overage({ enabled, available: enabled === false || (remaining === 0 && prepaidBalance === 0) ? false : null,
      used: extraUsed, limit: extraCap, remaining, balance: prepaidBalance, unit: "cents" });
  if (extra) limits.push(limit({ id: "grok_overage", label: "Grok on-demand credits", scope: "overage",
    used: extraUsed, limit: extraCap, remaining, unit: "cents", resetsAt: timestamp(config.billingPeriodEnd) ?? end }));
  return { source: "grok_cli_billing", planType: string(body.subscription_tier ?? body.subscriptionTier), limits, overage: extra };
}

async function openrouter(credential: string, request: typeof fetch): Promise<Observation> {
  const body = await readUsage("https://openrouter.ai/api/v1/key", {
    Authorization: `Bearer ${requireToken(credential)}`,
  }, request);
  const data = object(body.data);
  const cap = number(data.limit);
  const remaining = signedNumber(data.limit_remaining);
  const resetInterval = string(data.limit_reset);
  const limits = [limit({ id: "key_credits", label: "API key credit cap", scope: "api_key",
    limit: cap, remaining, used: cap != null
      ? remaining == null ? null : Math.max(0, cap - remaining)
      : number(data.usage),
    unit: "USD", resetInterval, windowDurationSeconds: resetInterval === "daily" ? 86400 : resetInterval === "weekly" ? 604800 : null,
    limitReached: remaining == null ? null : remaining <= 0,
  })];
  const free = object(data.free_model_daily_requests);
  if (Object.keys(free).length) limits.push(limit({ id: "free_requests", label: "Free model daily requests", scope: "free_models",
    used: number(free.used), limit: number(free.limit), remaining: number(free.remaining),
    unit: "requests", windowDurationSeconds: 86400,
    limitReached: number(free.remaining) == null ? null : number(free.remaining) === 0,
  }));
  // An unlimited per-key cap says nothing about the account's funded balance.
  return { source: "openrouter_key", planType: null, limits, overage: null };
}

async function boundless(credential: string, region: string | undefined, request: typeof fetch): Promise<Observation> {
  const body = await readUsage(`${boundlessApiOrigin(region)}/v1/credits`, {
    Authorization: `Bearer ${requireToken(credential)}`,
  }, request);
  const unit = (string(body.currency) ?? "USD").toUpperCase();
  const availableBalance = signedNumber(body.balance);
  const totalCredits = number(body.total_credits);
  const totalSpent = number(body.total_spent);
  const key = object(body.key);
  const keySpent = number(key.spent);
  const keyLimit = number(key.limit);
  const plan = object(body.plan);
  const planAllowance = number(plan.allowance);
  const planUsed = number(plan.used);
  const planLeft = number(plan.left);
  const planPercent = number(plan.percent);
  const planTeamCredits = number(plan.team_credits);
  const planOverage = bool(plan.overage);
  const hasSeatPlan = planAllowance != null || planUsed != null || planLeft != null || planPercent != null;
  const limits: AiConnectionUsageLimit[] = [];
  if (hasSeatPlan) {
    limits.push(limit({
      id: "seat_plan",
      label: string(plan.name) ? `${string(plan.name)} plan` : "Seat plan",
      scope: "seat_plan",
      used: planUsed,
      limit: planAllowance,
      remaining: planLeft,
      usedPercent: planPercent,
      unit,
      resetsAt: timestamp(plan.period_end),
      limitReached: planLeft != null ? planLeft <= 0 : null,
    }));
  }
  if (keySpent != null || keyLimit != null) {
    const remaining = keyLimit != null && keySpent != null ? Math.max(0, keyLimit - keySpent) : null;
    limits.push(limit({
      id: "key_credits",
      label: "API key credit cap",
      scope: "api_key",
      used: keySpent,
      limit: keyLimit,
      remaining,
      unit,
      limitReached: keyLimit != null && keySpent != null ? keySpent >= keyLimit : null,
    }));
  }
  if (totalCredits != null || totalSpent != null || planTeamCredits != null || (!hasSeatPlan && availableBalance != null)) {
    // Boundless's top-level `balance` combines seat plan left + Team credits when a seat plan is active,
    // while `total_credits - total_spent` (and `plan.team_credits`) report Team credits specifically.
    const remaining = totalCredits != null && totalSpent != null
      ? Math.max(0, totalCredits - totalSpent)
      : planTeamCredits ?? (!hasSeatPlan ? availableBalance : null);
    limits.push(limit({
      id: "team_credits",
      label: "Team credits",
      scope: null,
      used: totalSpent,
      limit: totalCredits,
      remaining,
      unit,
      limitReached: remaining != null ? remaining <= 0 : null,
    }));
  }
  return {
    source: "boundless_credits",
    planType: string(plan.name) ?? string(plan.tier),
    limits,
    overage: availableBalance == null && planOverage == null ? null : overage({
      enabled: planOverage,
      available: availableBalance == null ? null : availableBalance > 0,
      balance: availableBalance,
      unit: availableBalance == null ? null : unit,
    }),
  };
}

const probes = { xai: grok, openrouter };
const messages: Record<NonNullable<AiConnectionUsage["errorCode"]>, string> = {
  unsupported: "This provider does not expose usage limits through this sign-in method.",
  connection_unavailable: "Reconnect or enable this AI connection before checking usage.",
  authentication_required: "The provider could not authenticate this usage check. Reconnect the account.",
  // A 403 has no single proven cause, so the message names none.
  permission_denied: "The provider denied this usage check (permission denied). Usage is unavailable for this credential.",
  rate_limited: "The provider's usage endpoint throttled this check. This does not mean the account is out of usage or signed out.",
  provider_unavailable: "Could not read provider usage. Try again later.",
  invalid_response: "The provider did not return usable limit data. Try again later.",
  passive_telemetry_only: "Usage for this provider is collected passively from active agent runs; active usage probing is disabled.",
};

type ProbeResult = Omit<AiConnectionUsage, "connectionId" | "grantId">;

export async function probeAiConnectionUsage(
  metadata: AiConnectionMetadata,
  credential: string,
  options: { request?: typeof fetch } = {},
): Promise<ProbeResult> {
  return (await probeAiConnectionUsageDetailed(metadata, credential, options)).usage;
}

/** Like probeAiConnectionUsage, plus internal diagnostics and the retry hint for the cache. */
export async function probeAiConnectionUsageDetailed(
  metadata: AiConnectionMetadata,
  credential: string,
  options: { request?: typeof fetch; signal?: AbortSignal } = {},
): Promise<UsageCheckDiagnostics & { usage: ProbeResult; retryAfterMs: number | null }> {
  const base = { ...metadata, checkedAt: new Date().toISOString(), source: null, planType: null, limits: [], overage: null };
  if (metadata.provider === "github" || !supportsAiConnectionUsage(metadata.provider, metadata.method, metadata.routing)) {
    return { usage: { ...base, status: "unsupported", errorCode: "unsupported", message: messages.unsupported }, retryAfterMs: null };
  }
  // A routed connection (Boundless) is probed through its router's public API, not the vendor's.
  if (!metadata.routing && (isPassiveOnlyAiUsageProvider(metadata.provider, metadata.method) || metadata.provider === "google" || metadata.provider === "openai")) {
    return {
      usage: { ...base, status: "unavailable", errorCode: "passive_telemetry_only", message: messages.passive_telemetry_only },
      retryAfterMs: null,
    };
  }
  const { signal } = options;
  const baseRequest = options.request ?? fetch;
  // An abandoned check (its caller's deadline passed) must never reach the provider.
  const request: typeof fetch = signal
    ? (input, init) => { signal.throwIfAborted(); return baseRequest(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal }); }
    : baseRequest;
  try {
    signal?.throwIfAborted();
    let observation: Observation;
    if (metadata.routing?.kind === "boundless") {
      observation = await boundless(credential, metadata.routing.region, request);
    } else {
      const probe = probes[metadata.provider as keyof typeof probes];
      if (!probe) {
        return { usage: { ...base, status: "unsupported", errorCode: "unsupported", message: messages.unsupported }, retryAfterMs: null };
      }
      observation = await probe(credential, request);
    }
    if (!observation.limits.some((entry) => entry.usedPercent != null || entry.used != null || entry.limit != null || entry.limitReached != null || entry.allowed != null)
      && !Object.values(observation.overage ?? {}).some((value) => typeof value === "number" || typeof value === "boolean")) throw new ProbeFailure("invalid_response");
    return { usage: { ...base, ...observation, status: "ok", checkedAt: new Date().toISOString() }, retryAfterMs: null };
  } catch (error) {
    const errorCode = error instanceof ProbeFailure ? error.code : "provider_unavailable";
    return {
      usage: { ...base, status: errorCode === "authentication_required" || errorCode === "permission_denied" ? "unavailable" : "error", errorCode, message: messages[errorCode] },
      ...(error instanceof ProbeFailure ? { httpStatus: error.httpStatus } : usageErrorDiagnostics(error)),
      retryAfterMs: error instanceof ProbeFailure ? error.retryAfterMs : null,
    };
  }
}

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
/** The client supplies all measurements. A reset or an admission denial alone
 * does not establish a consumption percentage. */
export function subscriptionUsageFromSnapshot(
  identity: Pick<AiConnectionUsage, "connectionId" | "grantId" | "provider" | "method">,
  snapshot: ProviderRateLimitSnapshot,
): AiConnectionUsage {
  return {
    ...identity, status: "ok", checkedAt: snapshot.observedAt,
    source: snapshot.provider === "openai" ? "codex_rpc" : "antigravity_cli",
    planType: snapshot.planType ?? null,
    limits: snapshot.windows.map((window) => limit({
      id: window.id, label: window.label, observedAt: window.observedAt ?? snapshot.observedAt,
      windowDurationSeconds: window.windowMinutes == null ? null : window.windowMinutes * 60,
      usedPercent: window.usedPercent, resetsAt: window.resetsAt,
      remaining: window.remainingAmount ?? null, unit: window.remainingAmount != null ? "requests" : "percent",
      ...(window.disabled ? { disabled: true } : {}),
      allowed: window.status === "rejected" ? false : window.status === "allowed" ? true : null,
      limitReached: window.status === "rejected" || snapshot.limitReached?.windowId === window.id ? true : null,
    })),
    overage: null,
  };
}

/** [first delay, maximum delay] per failure; Retry-After is clamped to the same range. */
const backoff: Partial<Record<NonNullable<AiConnectionUsage["errorCode"]>, [number, number]>> = {
  rate_limited: [MINUTE, HOUR],
  authentication_required: [5 * MINUTE, HOUR],
  permission_denied: [5 * MINUTE, HOUR],
};
const defaultBackoff: [number, number] = [MINUTE, 15 * MINUTE];
const clamp = (value: number, [min, max]: [number, number]) => Math.min(max, Math.max(min, value));

/** Exponential backoff for consecutive failures, or a provider Retry-After, clamped. */
export function usageRetryDelay(errorCode: AiConnectionUsage["errorCode"], failures: number, retryAfterMs: number | null = null) {
  const range = (errorCode && backoff[errorCode]) || defaultBackoff;
  if (errorCode === "rate_limited" && retryAfterMs != null) return clamp(retryAfterMs, range);
  return clamp(range[0] * 2 ** Math.min(20, Math.max(0, failures - 1)), range);
}

/**
 * Identifies one credential of one grant. A credential change (new secret,
 * secret version, or grant update) yields a new key, so it never reuses a
 * cached result, failure backoff, or last good observation of the old one.
 */
export function aiConnectionUsageCacheKey(parts: {
  companyId: string; grantId: string; secretId: string | null; secretVersion: number | null; grantUpdatedAt: Date;
}) {
  return [parts.companyId, parts.grantId, parts.secretId ?? "-", parts.secretVersion ?? "-", parts.grantUpdatedAt.toISOString()].join(":");
}

interface UsageCacheEntry {
  value: AiConnectionUsage;
  expires: number;
  failures: number;
  lastGood?: AiConnectionUsageLastGood;
}

/**
 * One bounded cache with in-flight coalescing for provider usage checks. Both
 * the on-demand usage route and pool routing read through it, so concurrent or
 * repeated callers share one provider call, and a backed-off failure is
 * returned without calling the provider until its retry time.
 */
export function createAiConnectionUsageCache(options: { maxEntries?: number; now?: () => number; probeTimeoutMs?: number } = {}) {
  const maxEntries = options.maxEntries ?? 1000;
  // Bounds credential resolution plus the provider call, so a stuck check
  // cannot hold the in-flight slot for every later caller.
  const probeTimeoutMs = options.probeTimeoutMs ?? 30 * SECOND;
  const now = options.now ?? Date.now;
  const entries = new Map<string, UsageCacheEntry>();
  const inFlight = new Map<string, Promise<AiConnectionUsage>>();

  function store(key: string, entry: UsageCacheEntry) {
    entries.delete(key);
    entries.set(key, entry);
    // Evict the least recently written credentials first.
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
  }

  function settle(key: string, usage: AiConnectionUsage, retryAfterMs: number | null): AiConnectionUsage {
    const at = now();
    const previous = entries.get(key);
    if (usage.status === "ok") {
      const resets = usage.limits.map((entry) => Date.parse(entry.resetsAt ?? "")).filter((value) => Number.isFinite(value) && value > at);
      const lastGood: AiConnectionUsageLastGood = {
        stale: true, checkedAt: usage.checkedAt, source: usage.source, planType: usage.planType, limits: usage.limits, overage: usage.overage,
      };
      const resultLifetime = usage.source === "antigravity_cli" || usage.source === "codex_rpc" ? 5 * MINUTE : MINUTE;
      const received = Date.parse(usage.checkedAt);
      const expires = Math.min(at, Number.isFinite(received) ? received : at) + resultLifetime;
      store(key, { value: usage, expires: Math.min(expires, ...resets), failures: 0, lastGood });
      return usage;
    }
    // Unsupported or passive-only results never reached the provider; there is nothing to back off.
    if (usage.status === "unsupported" || usage.errorCode === "connection_unavailable" || usage.errorCode === "passive_telemetry_only") return usage;
    const failures = (previous?.failures ?? 0) + 1;
    const delay = usageRetryDelay(usage.errorCode, failures, retryAfterMs);
    // A live subscription may request a pause longer than the generic retry
    // cap. Both the manual and automatic paths must honor the whole pause.
    const hold = usage.method === "subscription" && usage.errorCode === "rate_limited"
      && retryAfterMs != null && Number.isFinite(retryAfterMs) ? retryAfterMs : 0;
    const expires = Math.min(8.64e15, at + Math.max(delay, hold));
    const lastGood = previous?.lastGood;
    const value: AiConnectionUsage = {
      ...usage,
      // A failed check reports no limits of its own; old data lives only in lastGood.
      limits: [], overage: null,
      retryAt: new Date(expires).toISOString(),
      ...(lastGood ? {
        lastGood,
        message: `${usage.message ?? "Usage unavailable."} The last successful reading is shown as stale data from ${lastGood.checkedAt}.`,
      } : {}),
    };
    store(key, { value, expires, failures, lastGood });
    return value;
  }

  return {
    /** The current cached result, without calling the provider. */
    peek(key: string): AiConnectionUsage | undefined {
      const entry = entries.get(key);
      return entry && entry.expires > now() ? entry.value : undefined;
    },
    /** Returns a cached result, joins an in-flight check, or runs one check. */
    /**
     * The probe receives a signal that aborts at the deadline. It must check the
     * signal after any wait (such as credential resolution) and pass it to the
     * provider request, so an expired check never calls the provider later.
     * An expired check never publishes its result either.
     */
    observe(key: string, probe: (signal: AbortSignal) => Promise<{ usage: AiConnectionUsage; retryAfterMs: number | null }>): Promise<AiConnectionUsage> {
      const cached = this.peek(key);
      if (cached) return Promise.resolve(cached);
      let pending = inFlight.get(key);
      if (!pending) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error("Usage check timed out")), probeTimeoutMs);
        const expired = new Promise<never>((_, reject) => {
          controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
        });
        const started: Promise<AiConnectionUsage> = Promise.race([Promise.resolve().then(() => probe(controller.signal)), expired])
          .then(({ usage, retryAfterMs }) => {
            controller.signal.throwIfAborted();
            return settle(key, usage, retryAfterMs);
          })
          .finally(() => { clearTimeout(timer); if (inFlight.get(key) === started) inFlight.delete(key); });
        // The abandoned probe may still settle later; its outcome is ignored.
        expired.catch(() => {});
        pending = started;
        inFlight.set(key, started);
      }
      return pending;
    },
    clear() { entries.clear(); inFlight.clear(); },
    get size() { return entries.size; },
  };
}

/** The process-wide cache shared by every usage caller. */
export const aiConnectionUsageCache = createAiConnectionUsageCache();

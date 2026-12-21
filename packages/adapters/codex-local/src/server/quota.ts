import { withoutServerEnvironmentMarker } from "@paperclipai/adapter-utils/remote-command-environment";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProviderQuotaResult, QuotaWindow } from "@paperclipai/adapter-utils";
import {
  classifyCodexAuthRefreshFailure,
  type CodexAuthRefreshFailureClass,
} from "./parse.js";

const CODEX_USAGE_SOURCE_RPC = "codex-rpc";
const MAX_QUOTA_ERROR_BODY_BYTES = 4_000;
const MAX_RPC_FRAME_BYTES = 64 * 1024;
const RPC_SHUTDOWN_GRACE_MS = 250;

export function codexHomeDir(): string {
  const fromEnv = process.env.CODEX_HOME;
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) return fromEnv.trim();
  return path.join(os.homedir(), ".codex");
}

interface CodexLegacyAuthFile {
  accessToken?: string | null;
  accountId?: string | null;
}

interface CodexTokenBlock {
  id_token?: string | null;
  access_token?: string | null;
  refresh_token?: string | null;
  account_id?: string | null;
}

interface CodexModernAuthFile {
  OPENAI_API_KEY?: string | null;
  tokens?: CodexTokenBlock | null;
  last_refresh?: string | null;
}

export interface CodexAuthInfo {
  accessToken: string;
  accountId: string | null;
  refreshToken: string | null;
  idToken: string | null;
  email: string | null;
  planType: string | null;
  lastRefresh: string | null;
}

function base64UrlDecode(input: string): string | null {
  try {
    let normalized = input.replace(/-/g, "+").replace(/_/g, "/");
    const remainder = normalized.length % 4;
    if (remainder > 0) normalized += "=".repeat(4 - remainder);
    return Buffer.from(normalized, "base64").toString("utf8");
  } catch {
    return null;
  }
}

function decodeJwtPayload(token: string | null | undefined): Record<string, unknown> | null {
  if (typeof token !== "string" || token.trim().length === 0) return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  const decoded = base64UrlDecode(parts[1] ?? "");
  if (!decoded) return null;
  try {
    const parsed = JSON.parse(decoded) as unknown;
    return typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function readNestedString(record: Record<string, unknown>, pathSegments: string[]): string | null {
  let current: unknown = record;
  for (const segment of pathSegments) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return null;
    current = (current as Record<string, unknown>)[segment];
  }
  return typeof current === "string" && current.trim().length > 0 ? current.trim() : null;
}

function parsePlanAndEmailFromToken(idToken: string | null, accessToken: string | null): {
  email: string | null;
  planType: string | null;
} {
  const payloads = [decodeJwtPayload(idToken), decodeJwtPayload(accessToken)].filter(
    (value): value is Record<string, unknown> => value != null,
  );
  for (const payload of payloads) {
    const directEmail = typeof payload.email === "string" ? payload.email : null;
    const authBlock =
      typeof payload["https://api.openai.com/auth"] === "object" &&
      payload["https://api.openai.com/auth"] !== null &&
      !Array.isArray(payload["https://api.openai.com/auth"])
        ? payload["https://api.openai.com/auth"] as Record<string, unknown>
        : null;
    const profileBlock =
      typeof payload["https://api.openai.com/profile"] === "object" &&
      payload["https://api.openai.com/profile"] !== null &&
      !Array.isArray(payload["https://api.openai.com/profile"])
        ? payload["https://api.openai.com/profile"] as Record<string, unknown>
        : null;
    const email =
      directEmail
      ?? (typeof profileBlock?.email === "string" ? profileBlock.email : null)
      ?? (typeof authBlock?.chatgpt_user_email === "string" ? authBlock.chatgpt_user_email : null);
    const planType =
      typeof authBlock?.chatgpt_plan_type === "string" ? authBlock.chatgpt_plan_type : null;
    if (email || planType) return { email: email ?? null, planType };
  }
  return { email: null, planType: null };
}

export async function readCodexAuthInfo(codexHome?: string): Promise<CodexAuthInfo | null> {
  const authPath = path.join(codexHome ?? codexHomeDir(), "auth.json");
  let raw: string;
  try {
    raw = await fs.readFile(authPath, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  const modern = obj as CodexModernAuthFile;
  const legacy = obj as CodexLegacyAuthFile;

  const accessToken =
    legacy.accessToken
    ?? modern.tokens?.access_token
    ?? readNestedString(obj, ["tokens", "access_token"]);
  if (typeof accessToken !== "string" || accessToken.length === 0) return null;

  const accountId =
    legacy.accountId
    ?? modern.tokens?.account_id
    ?? readNestedString(obj, ["tokens", "account_id"]);
  const refreshToken =
    modern.tokens?.refresh_token
    ?? readNestedString(obj, ["tokens", "refresh_token"]);
  const idToken =
    modern.tokens?.id_token
    ?? readNestedString(obj, ["tokens", "id_token"]);
  const { email, planType } = parsePlanAndEmailFromToken(idToken, accessToken);

  return {
    accessToken,
    accountId:
      typeof accountId === "string" && accountId.trim().length > 0 ? accountId.trim() : null,
    refreshToken:
      typeof refreshToken === "string" && refreshToken.trim().length > 0 ? refreshToken.trim() : null,
    idToken:
      typeof idToken === "string" && idToken.trim().length > 0 ? idToken.trim() : null,
    email,
    planType,
    lastRefresh:
      typeof modern.last_refresh === "string" && modern.last_refresh.trim().length > 0
        ? modern.last_refresh.trim()
        : null,
  };
}

/** Keep the exact duration reported by the client. Missing periods have no default. */
export function secondsToWindowLabel(seconds: number | null | undefined, fallback: string): string {
  if (!seconds || !Number.isSafeInteger(seconds) || seconds < 0) return fallback;
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

interface CodexRpcWindow {
  usedPercent?: number | null;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

interface CodexRpcCredits {
  hasCredits?: boolean | null;
  unlimited?: boolean | null;
  balance?: string | number | null;
}

interface CodexRpcLimit {
  limitId?: string | null;
  limitName?: string | null;
  primary?: CodexRpcWindow | null;
  secondary?: CodexRpcWindow | null;
  credits?: CodexRpcCredits | null;
  planType?: string | null;
}

interface CodexRpcRateLimitsResult {
  rateLimits?: CodexRpcLimit | null;
  rateLimitsByLimitId?: Record<string, CodexRpcLimit> | null;
}

interface CodexRpcAccountResult {
  account?: {
    type?: string | null;
    email?: string | null;
    planType?: string | null;
  } | null;
  requiresOpenaiAuth?: boolean | null;
}

export interface CodexRpcQuotaSnapshot {
  windows: QuotaWindow[];
  email: string | null;
  planType: string | null;
}

function unixSecondsToIso(value: number | null | undefined): string | null {
  if (typeof value !== "number" || value <= 0 || !Number.isFinite(new Date(value * 1000).getTime())) return null;
  return new Date(value * 1000).toISOString();
}

function buildCodexRpcWindow(label: string, window: CodexRpcWindow | null | undefined): QuotaWindow | null {
  if (!window) return null;
  return {
    label,
    usedPercent: typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent) && window.usedPercent >= 0 ? window.usedPercent : null,
    resetsAt: unixSecondsToIso(window.resetsAt),
    valueLabel: null,
    detail: null,
  };
}

function parseCreditBalance(value: string | number | null | undefined): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return `$${value.toFixed(2)} remaining`;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return `$${parsed.toFixed(2)} remaining`;
    }
    return value.trim();
  }
  return null;
}

export function mapCodexRpcQuota(result: CodexRpcRateLimitsResult, account?: CodexRpcAccountResult | null): CodexRpcQuotaSnapshot {
  const windows: QuotaWindow[] = [];
  const rootLimit = result.rateLimits ?? null;
  const allLimits = new Map<string, CodexRpcLimit>();
  if (rootLimit) allLimits.set(rootLimit.limitId ?? "codex", rootLimit);
  for (const [key, value] of Object.entries(result.rateLimitsByLimitId ?? {})) {
    if (value) allLimits.set(value.limitId ?? key, value);
  }

  for (const [limitId, limit] of allLimits) {
    const prefix = limitId === "codex" ? "" : `${limit.limitName ?? limitId} · `;
    for (const slot of ["primary", "secondary"] as const) {
      const value = limit[slot];
      if (!value) continue;
      const duration = secondsToWindowLabel((value.windowDurationMins ?? 0) * 60, slot);
      const window = buildCodexRpcWindow(`${prefix}${duration} limit`, value);
      if (window) windows.push(window);
    }
    if (limitId === "codex" && limit.credits && limit.credits.unlimited !== true) {
      windows.push({
        label: "Credits",
        usedPercent: null,
        resetsAt: null,
        valueLabel: parseCreditBalance(limit.credits.balance) ?? "N/A",
        detail: null,
      });
    }
  }

  return {
    windows,
    email:
      typeof account?.account?.email === "string" && account.account.email.trim().length > 0
        ? account.account.email.trim()
        : null,
    planType: [allLimits.get("codex")?.planType, rootLimit?.planType, account?.account?.planType]
      .find((value) => typeof value === "string" && value.trim())?.trim() ?? null,
  };
}

type PendingRequest = {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

class CodexRpcClient {
  private readonly proc: import("node:child_process").ChildProcessWithoutNullStreams;

  private nextId = 1;
  private buffer = "";
  private pending = new Map<number, PendingRequest>();
  private stderr = "";
  private failure: Error | null = null;
  private closed = false;

  constructor(loginHome?: string) {
    // The operator CLI can query its own login. An explicit sign-in check must
    // use only the isolated home and its auth file, never a global keychain.
    const args = ["-s", "read-only", "-a", "on-request"];
    if (loginHome !== undefined) {
      if (!path.isAbsolute(loginHome)) throw new Error("Invalid Codex login home");
      args.push("-c", 'cli_auth_credentials_store="file"');
    }
    this.proc = spawn("codex", [...args, "app-server"], {
      stdio: ["pipe", "pipe", "pipe"],
      ...(loginHome === undefined ? { env: withoutServerEnvironmentMarker(process.env) } : {
        cwd: loginHome,
        env: { PATH: process.env.PATH, HOME: loginHome, CODEX_HOME: loginHome },
      }),
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    this.proc.stderr.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-MAX_QUOTA_ERROR_BODY_BYTES);
    });
    this.proc.on("exit", () => {
      this.fail(new Error(this.stderr.trim() || "codex app-server closed unexpectedly"));
    });
    this.proc.on("close", () => {
      this.closed = true;
    });
    this.proc.on("error", (err: Error) => this.fail(err));
    // A child may close its input between writing a request and exiting.
    this.proc.stdin.on("error", (err: Error) => this.fail(err));
  }

  private fail(error: Error) {
    this.failure ??= error;
    this.buffer = "";
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(this.failure);
    }
    this.pending.clear();
  }

  private onStdout(chunk: string) {
    if (this.failure) return;
    this.buffer += chunk;
    while (true) {
      const newlineIndex = this.buffer.indexOf("\n");
      const frame = newlineIndex < 0 ? this.buffer : this.buffer.slice(0, newlineIndex);
      if (Buffer.byteLength(frame, "utf8") > MAX_RPC_FRAME_BYTES) {
        this.fail(new Error("codex app-server response exceeded the quota probe limit"));
        return;
      }
      if (newlineIndex < 0) break;
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (!line) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const parsed = value as Record<string, unknown>;
      const id = typeof parsed.id === "number" ? parsed.id : null;
      if (id == null) continue;
      const pending = this.pending.get(id);
      if (!pending) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (parsed.error != null) {
        const error = parsed.error as { message?: unknown };
        pending.reject(new Error(typeof error.message === "string"
          ? error.message.slice(0, MAX_QUOTA_ERROR_BODY_BYTES)
          : "codex app-server rejected the quota request"));
      } else if (!parsed.result || typeof parsed.result !== "object" || Array.isArray(parsed.result)) {
        pending.reject(new Error("codex app-server returned an invalid quota response"));
      } else {
        pending.resolve(parsed);
      }
    }
  }

  private request(method: string, params: Record<string, unknown> = {}, timeoutMs = 6_000): Promise<Record<string, unknown>> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params }) + "\n";
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new Error(`codex app-server timed out on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write(payload);
    });
  }

  private write(payload: string) {
    try {
      this.proc.stdin.write(payload);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error("codex app-server input failed"));
    }
  }

  private notify(method: string, params: Record<string, unknown> = {}) {
    this.write(JSON.stringify({ method, params }) + "\n");
  }

  async initialize() {
    await this.request("initialize", {
      clientInfo: {
        name: "paperclip",
        version: "0.0.0",
      },
    });
    this.notify("initialized", {});
  }

  async fetchRateLimits(): Promise<CodexRpcRateLimitsResult> {
    const message = await this.request("account/rateLimits/read");
    return (message.result as CodexRpcRateLimitsResult | undefined) ?? {};
  }

  async fetchAccount(): Promise<CodexRpcAccountResult | null> {
    try {
      const message = await this.request("account/read", { refreshToken: false });
      return (message.result as CodexRpcAccountResult | undefined) ?? null;
    } catch {
      return null;
    }
  }

  async shutdown() {
    this.fail(new Error("codex app-server quota probe closed"));
    this.proc.stdin.end();
    // A failed spawn has no process to signal. Never leave a live probe behind
    // when it ignores SIGTERM, including after a request or transport failure.
    if (this.closed || this.proc.pid == null) return;
    this.proc.kill("SIGTERM");
    await this.waitForClose();
    if (!this.closed) {
      this.proc.kill("SIGKILL");
      await this.waitForClose();
    }
  }

  private async waitForClose(): Promise<void> {
    if (this.closed) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.proc.removeListener("close", done);
        resolve();
      };
      const timer = setTimeout(done, RPC_SHUTDOWN_GRACE_MS);
      this.proc.once("close", done);
    });
  }
}

export async function fetchCodexRpcQuota(loginHome?: string): Promise<CodexRpcQuotaSnapshot> {
  const client = new CodexRpcClient(loginHome);
  try {
    await client.initialize();
    if (loginHome !== undefined) {
      const account = await client.fetchAccount();
      if (account?.account?.type !== "chatgpt") throw new Error("A ChatGPT sign-in is required");
      return mapCodexRpcQuota(await client.fetchRateLimits(), account);
    }
    const [limits, account] = await Promise.all([
      client.fetchRateLimits(),
      client.fetchAccount(),
    ]);
    return mapCodexRpcQuota(limits, account);
  } finally {
    await client.shutdown();
  }
}

export function readCodexQuotaErrorFamily(error: unknown): CodexAuthRefreshFailureClass | null {
  const message = error instanceof Error ? error.message : String(error);
  return classifyCodexAuthRefreshFailure({ errorMessage: message });
}

/** Operator-local diagnostics only. Managed checks use a running, grant-bound client. */
export async function getQuotaWindows(): Promise<ProviderQuotaResult> {
  const base = { provider: "openai", source: CODEX_USAGE_SOURCE_RPC };
  try {
    const { windows } = await fetchCodexRpcQuota();
    if (windows.length) return { ...base, ok: true, windows };
    return { ...base, ok: false, error: "Codex app-server reported no windows", windows: [] };
  } catch (error) {
    return { ...base, ok: false, error: "Codex app-server quota unavailable", windows: [],
      errorFamily: readCodexQuotaErrorFamily(error) ?? undefined };
  }
}

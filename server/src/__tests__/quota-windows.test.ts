import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";

// Pure utility functions — import directly from adapter source
import {
  toPercent,
  fetchWithTimeout,
  fetchClaudeQuota,
  parseClaudeCliUsageText,
  readClaudeToken,
  claudeConfigDir,
} from "@paperclipai/adapter-claude-local/server";

import {
  secondsToWindowLabel,
  readCodexAuthInfo,
  mapCodexRpcQuota,
  codexHomeDir,
} from "@paperclipai/adapter-codex-local/server";

// ---------------------------------------------------------------------------
// toPercent
// ---------------------------------------------------------------------------

describe("toPercent", () => {
  it("returns null for null input", () => {
    expect(toPercent(null)).toBe(null);
  });

  it("returns null for undefined input", () => {
    expect(toPercent(undefined)).toBe(null);
  });

  it("converts 0 to 0", () => {
    expect(toPercent(0)).toBe(0);
  });

  it("treats values < 1 as fraction and multiplies by 100 (0.5 → 50%)", () => {
    expect(toPercent(0.5)).toBe(50);
  });

  it("treats values >= 1 as already-percentage (34 → 34%)", () => {
    expect(toPercent(34.0)).toBe(34);
    expect(toPercent(91.0)).toBe(91);
  });

  it("treats value exactly 1.0 as 1% (not 100%) — the < 1 heuristic boundary", () => {
    // 1.0 is NOT < 1, so it is treated as already-percentage → 1%
    expect(toPercent(1.0)).toBe(1);
  });

  it("clamps overshoot to 100", () => {
    expect(toPercent(105)).toBe(100);
    expect(toPercent(101)).toBe(100);
  });

  it("rounds to nearest integer for fractions", () => {
    expect(toPercent(0.333)).toBe(33);
    expect(toPercent(0.666)).toBe(67);
  });

  it("rounds to nearest integer for percentages", () => {
    expect(toPercent(48.52)).toBe(49);
    expect(toPercent(23.4)).toBe(23);
  });
});

// ---------------------------------------------------------------------------
// secondsToWindowLabel
// ---------------------------------------------------------------------------

describe("secondsToWindowLabel", () => {
  it("returns fallback for null seconds", () => {
    expect(secondsToWindowLabel(null, "Primary")).toBe("Primary");
  });

  it("returns fallback for undefined seconds", () => {
    expect(secondsToWindowLabel(undefined, "Secondary")).toBe("Secondary");
  });

  it.each([[3600, "1h"], [18_000, "5h"], [21_600, "6h"], [86_400, "1d"], [86_401, "86401s"], [604_800, "7d"], [5_400, "90m"]] as const)("keeps the actual %s second duration", (seconds, label) => {
    expect(secondsToWindowLabel(seconds, "fallback")).toBe(label);
  });
  it.each([[0, 0], [0.5, 0.5], [1, 1], [105, 105], [-1, null], [null, null]] as const)("preserves valid percentage points (%s)", (value, expected) => {
    expect(mapCodexRpcQuota({ rateLimits: { primary: { usedPercent: value } } }).windows[0]).toMatchObject({
      label: "primary limit", usedPercent: expected,
    });
  });
});

describe("readClaudeToken", () => {
  const savedEnv = process.env.CLAUDE_CONFIG_DIR;

  afterEach(() => {
    if (savedEnv === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = savedEnv;
    }
    vi.restoreAllMocks();
  });

  it("returns null when credentials.json does not exist", async () => {
    // Point to a directory that does not have credentials.json
    process.env.CLAUDE_CONFIG_DIR = "/tmp/__no_such_paperclip_dir__";
    const token = await readClaudeToken();
    expect(token).toBe(null);
  });

  it("returns null for malformed JSON", async () => {
    const tmpDir = path.join(os.tmpdir(), `paperclip-test-claude-${Date.now()}`);
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(tmpDir, { recursive: true }).then(() =>
        fs.writeFile(path.join(tmpDir, "credentials.json"), "not-json"),
      ),
    );
    process.env.CLAUDE_CONFIG_DIR = tmpDir;
    const token = await readClaudeToken();
    expect(token).toBe(null);
    await import("node:fs/promises").then((fs) => fs.rm(tmpDir, { recursive: true }));
  });

  it("returns null when claudeAiOauth key is missing", async () => {
    const tmpDir = path.join(os.tmpdir(), `paperclip-test-claude-${Date.now()}`);
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(tmpDir, { recursive: true }).then(() =>
        fs.writeFile(path.join(tmpDir, "credentials.json"), JSON.stringify({ other: "data" })),
      ),
    );
    process.env.CLAUDE_CONFIG_DIR = tmpDir;
    const token = await readClaudeToken();
    expect(token).toBe(null);
    await import("node:fs/promises").then((fs) => fs.rm(tmpDir, { recursive: true }));
  });

  it("returns null when accessToken is an empty string", async () => {
    const tmpDir = path.join(os.tmpdir(), `paperclip-test-claude-${Date.now()}`);
    const creds = { claudeAiOauth: { accessToken: "" } };
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(tmpDir, { recursive: true }).then(() =>
        fs.writeFile(path.join(tmpDir, "credentials.json"), JSON.stringify(creds)),
      ),
    );
    process.env.CLAUDE_CONFIG_DIR = tmpDir;
    const token = await readClaudeToken();
    expect(token).toBe(null);
    await import("node:fs/promises").then((fs) => fs.rm(tmpDir, { recursive: true }));
  });

  it("returns the token when credentials file is well-formed", async () => {
    const tmpDir = path.join(os.tmpdir(), `paperclip-test-claude-${Date.now()}`);
    const creds = { claudeAiOauth: { accessToken: "my-test-token" } };
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(tmpDir, { recursive: true }).then(() =>
        fs.writeFile(path.join(tmpDir, "credentials.json"), JSON.stringify(creds)),
      ),
    );
    process.env.CLAUDE_CONFIG_DIR = tmpDir;
    const token = await readClaudeToken();
    expect(token).toBe("my-test-token");
    await import("node:fs/promises").then((fs) => fs.rm(tmpDir, { recursive: true }));
  });

  it("reads the token from .credentials.json when that is the available Claude auth file", async () => {
    const tmpDir = path.join(os.tmpdir(), `paperclip-test-claude-${Date.now()}`);
    const creds = { claudeAiOauth: { accessToken: "dotfile-token" } };
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(tmpDir, { recursive: true }).then(() =>
        fs.writeFile(path.join(tmpDir, ".credentials.json"), JSON.stringify(creds)),
      ),
    );
    process.env.CLAUDE_CONFIG_DIR = tmpDir;
    const token = await readClaudeToken();
    expect(token).toBe("dotfile-token");
    await import("node:fs/promises").then((fs) => fs.rm(tmpDir, { recursive: true }));
  });
});

describe("parseClaudeCliUsageText", () => {
  it("parses the Claude usage panel layout into quota windows", () => {
    const raw = `
      Settings:  Status   Config   Usage
      Current session
      2% used
      Resets 5pm (America/Chicago)

      Current week (all models)
      47% used
      Resets Mar 18 at 7:59am (America/Chicago)

      Current week (Sonnet only)
      0% used
      Resets Mar 18 at 8:59am (America/Chicago)

      Extra usage
      Extra usage not enabled • /extra-usage to enable
    `;

    expect(parseClaudeCliUsageText(raw)).toEqual([
      {
        label: "Current session",
        usedPercent: 2,
        resetsAt: null,
        valueLabel: null,
        detail: "Resets 5pm (America/Chicago)",
      },
      {
        label: "Current week (all models)",
        usedPercent: 47,
        resetsAt: null,
        valueLabel: null,
        detail: "Resets Mar 18 at 7:59am (America/Chicago)",
      },
      {
        label: "Current week (Sonnet only)",
        usedPercent: 0,
        resetsAt: null,
        valueLabel: null,
        detail: "Resets Mar 18 at 8:59am (America/Chicago)",
      },
      {
        label: "Extra usage",
        usedPercent: null,
        resetsAt: null,
        valueLabel: null,
        detail: "Extra usage not enabled • /extra-usage to enable",
      },
    ]);
  });

  it("throws a useful error when the Claude CLI panel reports a usage load failure", () => {
    expect(() => parseClaudeCliUsageText("Failed to load usage data")).toThrow(
      "Claude CLI could not load usage data. Open the CLI and retry `/usage`.",
    );
  });
});

// ---------------------------------------------------------------------------
// readCodexAuthInfo — filesystem paths
// ---------------------------------------------------------------------------

describe("readCodexAuthInfo", () => {
  const savedEnv = process.env.CODEX_HOME;

  afterEach(() => {
    if (savedEnv === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = savedEnv;
    }
  });

  it("returns null when auth.json does not exist", async () => {
    process.env.CODEX_HOME = "/tmp/__no_such_paperclip_codex_dir__";
    const result = await readCodexAuthInfo();
    expect(result).toBe(null);
  });

  it("returns null for malformed JSON", async () => {
    const tmpDir = path.join(os.tmpdir(), `paperclip-test-codex-${Date.now()}`);
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(tmpDir, { recursive: true }).then(() =>
        fs.writeFile(path.join(tmpDir, "auth.json"), "{bad json"),
      ),
    );
    process.env.CODEX_HOME = tmpDir;
    const result = await readCodexAuthInfo();
    expect(result).toBe(null);
    await import("node:fs/promises").then((fs) => fs.rm(tmpDir, { recursive: true }));
  });

  it("returns null when accessToken is absent", async () => {
    const tmpDir = path.join(os.tmpdir(), `paperclip-test-codex-${Date.now()}`);
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(tmpDir, { recursive: true }).then(() =>
        fs.writeFile(path.join(tmpDir, "auth.json"), JSON.stringify({ accountId: "acc-1" })),
      ),
    );
    process.env.CODEX_HOME = tmpDir;
    const result = await readCodexAuthInfo();
    expect(result).toBe(null);
    await import("node:fs/promises").then((fs) => fs.rm(tmpDir, { recursive: true }));
  });

  it("reads the legacy flat auth shape", async () => {
    const tmpDir = path.join(os.tmpdir(), `paperclip-test-codex-${Date.now()}`);
    const auth = { accessToken: "codex-token", accountId: "acc-123" };
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(tmpDir, { recursive: true }).then(() =>
        fs.writeFile(path.join(tmpDir, "auth.json"), JSON.stringify(auth)),
      ),
    );
    process.env.CODEX_HOME = tmpDir;
    const result = await readCodexAuthInfo();
    expect(result).toMatchObject({
      accessToken: "codex-token",
      accountId: "acc-123",
      email: null,
      planType: null,
    });
    await import("node:fs/promises").then((fs) => fs.rm(tmpDir, { recursive: true }));
  });

  it("reads the modern nested auth shape", async () => {
    const tmpDir = path.join(os.tmpdir(), `paperclip-test-codex-${Date.now()}`);
    const jwtPayload = Buffer.from(
      JSON.stringify({
        email: "codex@example.com",
        "https://api.openai.com/auth": {
          chatgpt_plan_type: "pro",
          chatgpt_user_email: "codex@example.com",
        },
      }),
    ).toString("base64url");
    const auth = {
      tokens: {
        access_token: `header.${jwtPayload}.sig`,
        account_id: "acc-modern",
        refresh_token: "refresh-me",
        id_token: `header.${jwtPayload}.sig`,
      },
      last_refresh: "2026-03-14T12:00:00Z",
    };
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(tmpDir, { recursive: true }).then(() =>
        fs.writeFile(path.join(tmpDir, "auth.json"), JSON.stringify(auth)),
      ),
    );
    process.env.CODEX_HOME = tmpDir;
    const result = await readCodexAuthInfo();
    expect(result).toMatchObject({
      accessToken: `header.${jwtPayload}.sig`,
      accountId: "acc-modern",
      refreshToken: "refresh-me",
      email: "codex@example.com",
      planType: "pro",
      lastRefresh: "2026-03-14T12:00:00Z",
    });
    await import("node:fs/promises").then((fs) => fs.rm(tmpDir, { recursive: true }));
  });
});

describe("fetchClaudeQuota", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rejects without making any outbound HTTP request", async () => {
    await expect(fetchClaudeQuota("token")).rejects.toThrow("passive");
    expect(fetch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// mapCodexRpcQuota — response parsing (credits, windows)
// ---------------------------------------------------------------------------

describe("mapCodexRpcQuota", () => {
  it("maps account and model-specific Codex limits into quota windows", () => {
    const snapshot = mapCodexRpcQuota(
      {
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: 1_763_500_000 },
          secondary: { usedPercent: 27, windowDurationMins: 10_080 },
          planType: "pro",
        },
        rateLimitsByLimitId: {
          codex_bengalfox: {
            limitId: "codex_bengalfox",
            limitName: "GPT-5.3-Codex-Spark",
            primary: { usedPercent: 8, windowDurationMins: 300 },
            secondary: { usedPercent: 20, windowDurationMins: 10_080 },
          },
        },
      },
      {
        account: {
          email: "codex@example.com",
          planType: "pro",
        },
      },
    );

    expect(snapshot.email).toBe("codex@example.com");
    expect(snapshot.planType).toBe("pro");
    expect(snapshot.windows).toEqual([
      {
        label: "5h limit",
        usedPercent: 1,
        resetsAt: "2025-11-18T21:06:40.000Z",
        valueLabel: null,
        detail: null,
      },
      {
        label: "7d limit",
        usedPercent: 27,
        resetsAt: null,
        valueLabel: null,
        detail: null,
      },
      {
        label: "GPT-5.3-Codex-Spark · 5h limit",
        usedPercent: 8,
        resetsAt: null,
        valueLabel: null,
        detail: null,
      },
      {
        label: "GPT-5.3-Codex-Spark · 7d limit",
        usedPercent: 20,
        resetsAt: null,
        valueLabel: null,
        detail: null,
      },
    ]);
  });

  it("includes a credits row when the root Codex limit reports finite credits", () => {
    const snapshot = mapCodexRpcQuota({
      rateLimits: {
        limitId: "codex",
        credits: {
          unlimited: false,
          balance: "12.34",
        },
      },
    });

    expect(snapshot.windows).toEqual([
      {
        label: "Credits",
        usedPercent: null,
        resetsAt: null,
        valueLabel: "$12.34 remaining",
        detail: null,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// fetchWithTimeout — abort on timeout
// ---------------------------------------------------------------------------

describe("fetchWithTimeout", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("resolves normally when fetch completes before timeout", async () => {
    const mockResponse = { ok: true, status: 200, json: async () => ({}) } as Response;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockResponse));

    const result = await fetchWithTimeout("https://example.com", {}, 5000);
    expect(result.ok).toBe(true);
  });

  it("rejects with abort error when fetch takes too long", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              reject(new DOMException("The operation was aborted.", "AbortError"));
            });
          }),
      ),
    );

    const promise = fetchWithTimeout("https://example.com", {}, 1000);
    vi.advanceTimersByTime(1001);
    await expect(promise).rejects.toThrow("aborted");
  });
});

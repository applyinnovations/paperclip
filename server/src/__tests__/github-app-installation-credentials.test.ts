import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createGitHubAppInstallationTokenSource,
  GITHUB_APP_TOKEN_REFRESH_MARGIN_MS,
  readGitHubAppInstallationConfig,
} from "../services/github-app-installation-credentials.js";
import { GITHUB_TOKEN_PROFILE_PERMISSIONS, type GitHubTokenProfile } from "@paperclipai/shared";
import { buildGitAuthInvocation, createGitRemoteAuthProvider } from "../services/git-credentials.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const COMPANY = "company-1";
const ENV = {
  PAPERCLIP_GITHUB_APP_ID: "5462605",
  PAPERCLIP_GITHUB_APP_INSTALLATION_ID: "777",
  PAPERCLIP_GITHUB_APP_PRIVATE_KEY_FILE: "/run/secrets/github-app/private-key.pem",
  PAPERCLIP_GITHUB_APP_COMPANY_IDS: `${COMPANY}, company-2`,
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const GENERIC_MINT_ERROR =
  "The GitHub App could not issue an installation token; check the App ID, private key and installation";
const PROVIDER_BODY_SENTINEL = "RAW_PROVIDER_BODY_SENTINEL";

function githubStub(options: {
  tokenStatus?: number;
  networkError?: boolean;
  expiresInMs?: number;
  now?: () => Date;
  rejectPermissions?: boolean;
  rejectAll422?: boolean;
} = {}) {
  const calls: { url: string; method: string; authorization?: string; body?: unknown }[] = [];
  let minted = 0;
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? "GET",
      authorization: headers.get("authorization") ?? undefined,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    if (url.endsWith("/app/installations/777/access_tokens")) {
      if (options.networkError) throw new TypeError("fetch failed");
      if (options.rejectAll422) return json(422, { message: `Unprocessable ${PROVIDER_BODY_SENTINEL}` });
      if (options.tokenStatus && options.tokenStatus !== 201) return json(options.tokenStatus, { message: "Not Found" });
      // GitHub answers 422 when a requested permission exceeds what the installation grants.
      if (options.rejectPermissions && calls.at(-1)?.body && "permissions" in (calls.at(-1)!.body as object)) {
        return json(422, {
          message: "The permissions requested are not granted to this installation.",
          detail: PROVIDER_BODY_SENTINEL,
        });
      }
      minted += 1;
      const now = options.now?.() ?? new Date();
      return json(201, {
        token: `ghs_installation_${minted}`,
        expires_at: new Date(now.getTime() + (options.expiresInMs ?? 60 * 60_000)).toISOString(),
      });
    }
    if (url.endsWith("/app")) return json(200, { slug: "paperclip-xlab-now" });
    if (url.includes("/users/paperclip-xlab-now%5Bbot%5D")) return json(200, { id: 4242, login: "paperclip-xlab-now[bot]" });
    return json(404, { message: "Not Found" });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

describe("GitHub App installation configuration", () => {
  it("is disabled when unset and fails closed when partially configured", () => {
    expect(readGitHubAppInstallationConfig({})).toEqual({ status: "disabled" });
    const partial = readGitHubAppInstallationConfig({ PAPERCLIP_GITHUB_APP_ID: "1" });
    expect(partial.status).toBe("invalid");
    expect(partial.status === "invalid" && partial.error).toContain("PAPERCLIP_GITHUB_APP_COMPANY_IDS");
    expect(readGitHubAppInstallationConfig({ ...ENV, PAPERCLIP_GITHUB_APP_ID: "abc" }).status).toBe("invalid");
    expect(readGitHubAppInstallationConfig({ ...ENV, PAPERCLIP_GITHUB_APP_REPOSITORIES: "org/repo" }).status).toBe("invalid");
  });
});

describe("GitHub App installation tokens", () => {
  it("mints a token with an RS256 App JWT, scopes it, and caches it until shortly before expiry", async () => {
    let clock = new Date("2026-10-25T00:00:00Z");
    const github = githubStub({ now: () => clock });
    const source = createGitHubAppInstallationTokenSource({
      env: { ...ENV, PAPERCLIP_GITHUB_APP_REPOSITORIES: "xlab-deployments,xlab-containers" },
      fetchImpl: github.fetchImpl,
      readPrivateKey: async () => PEM,
      now: () => clock,
    });

    const first = await source.resolve(COMPANY);
    expect(first.status).toBe("available");
    if (first.status !== "available") return;
    expect(first.credential).toMatchObject({
      token: "ghs_installation_1",
      source: "github_app",
      identitySource: "app",
      githubIdentity: { userId: "4242", login: "paperclip-xlab-now[bot]" },
    });

    const exchange = github.calls.find((call) => call.url.endsWith("/access_tokens"))!;
    expect(exchange.method).toBe("POST");
    expect(exchange.body).toEqual({ repositories: ["xlab-deployments", "xlab-containers"] });
    const jwt = exchange.authorization!.replace(/^Bearer /, "");
    const [header, payload, signature] = jwt.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(payload!, "base64url").toString()).iss).toBe("5462605");
    expect(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), createPublicKey(privateKey), Buffer.from(signature!, "base64url"))).toBe(true);

    // Reused while fresh, refreshed inside the margin before expiry.
    clock = new Date(clock.getTime() + 30 * 60_000);
    expect(await source.resolve(COMPANY)).toMatchObject({ credential: { token: "ghs_installation_1" } });
    clock = new Date(clock.getTime() + 30 * 60_000 - GITHUB_APP_TOKEN_REFRESH_MARGIN_MS + 1);
    expect(await source.resolve(COMPANY)).toMatchObject({ credential: { token: "ghs_installation_2" } });
    expect(github.calls.filter((call) => call.url.endsWith("/access_tokens"))).toHaveLength(2);
  });

  it("is not offered to companies outside the allow-list", async () => {
    const github = githubStub();
    const source = createGitHubAppInstallationTokenSource({ env: ENV, fetchImpl: github.fetchImpl, readPrivateKey: async () => PEM });
    expect(await source.resolve("other-company")).toEqual({ status: "not_applicable" });
    expect(github.calls).toHaveLength(0);
  });

  it("reports which companies have an App configured without contacting GitHub", () => {
    const github = githubStub();
    const source = createGitHubAppInstallationTokenSource({ env: ENV, fetchImpl: github.fetchImpl, readPrivateKey: async () => PEM });
    expect(source.configured(COMPANY)).toBe(true);
    expect(source.configured("other-company")).toBe(false);
    expect(createGitHubAppInstallationTokenSource({ env: {} }).configured(COMPANY)).toBe(false);
    expect(github.calls).toHaveLength(0);
  });

  it.each([
    ["an unreadable private key", { readPrivateKey: async () => "not a pem" }],
    ["an uninstalled or revoked App", { tokenStatus: 404 }],
    ["a rejected App JWT", { tokenStatus: 401 }],
  ])("fails closed without leaking credential material for %s", async (_name, options) => {
    const github = githubStub({ tokenStatus: "tokenStatus" in options ? options.tokenStatus : undefined });
    const source = createGitHubAppInstallationTokenSource({
      env: ENV,
      fetchImpl: github.fetchImpl,
      readPrivateKey: "readPrivateKey" in options ? options.readPrivateKey : async () => PEM,
    });
    const result = await source.resolve(COMPANY);
    expect(result.status).toBe("unavailable");
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE KEY|not a pem|Bearer|eyJ/);
  });

  it("mints each profile with its exact down-scoped permissions and keeps profile caches apart", async () => {
    const github = githubStub();
    const source = createGitHubAppInstallationTokenSource({
      env: { ...ENV, PAPERCLIP_GITHUB_APP_REPOSITORIES: "example-repo" },
      fetchImpl: github.fetchImpl,
      readPrivateKey: async () => PEM,
    });
    const tokenOf = async (companyId: string, profile?: GitHubTokenProfile) => {
      const result = await source.resolve(companyId, profile ? { profile } : undefined);
      if (result.status !== "available") throw new Error("expected a credential");
      return result.credential.token;
    };
    const exchanges = () => github.calls.filter((call) => call.url.endsWith("/access_tokens")).map((call) => call.body);

    expect(await tokenOf(COMPANY)).toBe("ghs_installation_1");
    expect(await tokenOf(COMPANY, "write")).toBe("ghs_installation_1");
    expect(await tokenOf(COMPANY, "review")).toBe("ghs_installation_2");
    expect(await tokenOf(COMPANY, "read-only")).toBe("ghs_installation_3");
    expect(exchanges()).toEqual([
      { repositories: ["example-repo"] },
      {
        repositories: ["example-repo"],
        permissions: {
          contents: "read", metadata: "read", pull_requests: "write", issues: "write", checks: "read", statuses: "read",
        },
      },
      {
        repositories: ["example-repo"],
        permissions: {
          contents: "read", metadata: "read", pull_requests: "read", issues: "write", checks: "read", statuses: "read",
        },
      },
    ]);

    // Each profile reuses only its own cached token.
    expect(await tokenOf(COMPANY, "review")).toBe("ghs_installation_2");
    expect(await tokenOf(COMPANY, "read-only")).toBe("ghs_installation_3");
    expect(await tokenOf(COMPANY, "write")).toBe("ghs_installation_1");
    // Another company on the same App gets its own entries.
    expect(await tokenOf("company-2", "review")).toBe("ghs_installation_4");
    expect(exchanges()).toHaveLength(4);

    // Invalidating one company drops every profile of that company only.
    source.invalidate(COMPANY);
    expect(await tokenOf("company-2", "review")).toBe("ghs_installation_4");
    expect(await tokenOf(COMPANY, "review")).toBe("ghs_installation_5");
    expect(await tokenOf(COMPANY, "write")).toBe("ghs_installation_6");
    expect(exchanges().at(-1)).toEqual({ repositories: ["example-repo"] });
  });

  it("does not hand out a cached full token while a down-scoped mint fails", async () => {
    const github = githubStub({ rejectPermissions: true });
    const source = createGitHubAppInstallationTokenSource({ env: ENV, fetchImpl: github.fetchImpl, readPrivateKey: async () => PEM });
    expect(await source.resolve(COMPANY)).toMatchObject({ status: "available", credential: { token: "ghs_installation_1" } });
    const review = await source.resolve(COMPANY, { profile: "review" });
    expect(review.status).toBe("unavailable");
    expect(JSON.stringify(review)).not.toContain("ghs_installation_1");
    expect(await source.resolve(COMPANY)).toMatchObject({ status: "available", credential: { token: "ghs_installation_1" } });
  });

  it.each(["review", "read-only"] as const)(
    "explains a %s mint GitHub refuses with HTTP 422 for missing permissions, without leaking",
    async (profile) => {
      const github = githubStub({ rejectPermissions: true });
      const warn = vi.fn();
      const source = createGitHubAppInstallationTokenSource({
        env: ENV,
        fetchImpl: github.fetchImpl,
        readPrivateKey: async () => PEM,
        logger: { warn } as never,
      });
      // A cached full token must not leak into, or stand in for, the down-scoped failure.
      expect(await source.resolve(COMPANY)).toMatchObject({ status: "available", credential: { token: "ghs_installation_1" } });

      const result = await source.resolve(COMPANY, { profile });
      const requested = Object.entries(GITHUB_TOKEN_PROFILE_PERMISSIONS[profile]).map(([name, access]) => `${name}:${access}`);
      expect(requested.length).toBeGreaterThan(0);
      expect(result).toEqual({
        status: "unavailable",
        error:
          `The GitHub App installation 777 is missing one or more permissions required by the "${profile}" token profile ` +
          `(requested: ${requested.join(", ")}). ` +
          "Update the GitHub App's repository permissions and accept the permission update on the installation",
      });

      expect(warn).toHaveBeenCalledTimes(1);
      const [fields, message] = warn.mock.calls[0]!;
      expect(fields).toEqual({
        kind: "github_app_installation_permission_rejected",
        providerStatus: 422,
        companyId: COMPANY,
        appId: "5462605",
        installationId: "777",
        profile,
        requestedPermissions: requested,
      });
      expect(typeof message).toBe("string");

      for (const output of [JSON.stringify(result), JSON.stringify(warn.mock.calls)]) {
        expect(output).not.toContain(PROVIDER_BODY_SENTINEL);
        expect(output).not.toContain("ghs_installation_1");
        expect(output).not.toMatch(/PRIVATE KEY|eyJ|Bearer/);
      }
      // The failed profile is not cached; the full token still is.
      expect(await source.resolve(COMPANY)).toMatchObject({ status: "available", credential: { token: "ghs_installation_1" } });
    },
  );

  it.each([
    ["HTTP 401", { tokenStatus: 401 }, "review"],
    ["HTTP 404", { tokenStatus: 404 }, "read-only"],
    ["HTTP 500", { tokenStatus: 500 }, "review"],
    ["a network error", { networkError: true }, "read-only"],
    ["an unreadable private key", { readPrivateKey: async () => "not a pem" }, "review"],
    ["HTTP 422 for the write profile", { rejectAll422: true }, "write"],
  ] as const)("keeps the generic error and no permission warning for %s", async (_name, options, profile) => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const github = githubStub({
        tokenStatus: "tokenStatus" in options ? options.tokenStatus : undefined,
        networkError: "networkError" in options,
        rejectAll422: "rejectAll422" in options,
      });
      const warn = vi.fn();
      const source = createGitHubAppInstallationTokenSource({
        env: ENV,
        fetchImpl: github.fetchImpl,
        readPrivateKey: "readPrivateKey" in options ? options.readPrivateKey : async () => PEM,
        logger: { warn } as never,
      });
      const pending = source.resolve(COMPANY, { profile });
      // 5xx and network failures are retried inline; skip the backoff.
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result).toEqual({ status: "unavailable", error: GENERIC_MINT_ERROR });
      expect(warn).not.toHaveBeenCalled();
      if ("rejectAll422" in options) {
        expect(github.calls.find((call) => call.url.endsWith("/access_tokens"))?.body).toBeUndefined();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands agents only the installation token, never the App key or JWT", async () => {
    const github = githubStub();
    const source = createGitHubAppInstallationTokenSource({ env: ENV, fetchImpl: github.fetchImpl, readPrivateKey: async () => PEM });
    const result = await source.resolve(COMPANY);
    if (result.status !== "available") throw new Error("expected a credential");
    const env = JSON.stringify(buildGitAuthInvocation(result.credential).env);
    expect(env).toContain("ghs_installation_1");
    expect(env).not.toMatch(/PRIVATE KEY|eyJ/);
    expect(env).toContain("4242+paperclip-xlab-now[bot]@users.noreply.github.com");
  });
});

describe("git remote credential resolution order", () => {
  const remote = "https://github.com/applyinnovations/xlab-deployments.git";
  const noSecrets = { getByName: async () => null, resolveSecretValue: async () => "" };
  const available = { resolve: async () => ({ status: "available" as const, credential: { token: "ghs_app", source: "github_app" as const, secretName: null },
    expiresAt: "2026-01-01T01:00:00.000Z", appId: "1", installationId: "2" }) };

  it("prefers a company secret, then the GitHub App, before the server environment token", async () => {
    const withSecret = createGitRemoteAuthProvider(null as never, COMPANY, undefined, {
      secrets: { getByName: async () => ({ id: "secret-1" }), resolveSecretValue: async () => "company-token" },
      env: { GITHUB_TOKEN: "env-token" },
      githubApp: available,
    });
    expect((await withSecret(remote))?.source).toBe("company_secret");

    const withApp = createGitRemoteAuthProvider(null as never, COMPANY, undefined, {
      secrets: noSecrets, env: { GITHUB_TOKEN: "env-token" }, githubApp: available,
    });
    expect(await withApp(remote)).toMatchObject({ source: "github_app", env: { PAPERCLIP_GIT_TOKEN: "ghs_app" } });
  });

  it("gives a down-scoped agent only its profile's App token, never a secret or environment token", async () => {
    const agentDb = (permissions: Record<string, unknown> | null) => ({
      select: () => ({ from: () => ({ where: async () => (permissions ? [{ permissions }] : []) }) }),
    }) as never;
    const resolve = vi.fn(available.resolve);
    const withSecret = { getByName: async () => ({ id: "secret-1" }), resolveSecretValue: async () => "company-token" };
    const provider = createGitRemoteAuthProvider(agentDb({ githubTokenProfile: "review" }), COMPANY, { agentId: "reviewer" }, {
      secrets: withSecret, env: { GITHUB_TOKEN: "env-token" }, githubApp: { resolve },
    });
    expect(await provider(remote)).toMatchObject({ source: "github_app", env: { PAPERCLIP_GIT_TOKEN: "ghs_app" } });
    expect(resolve).toHaveBeenCalledWith(COMPANY, { profile: "review" });

    // An unknown profile value and an agent outside the company both fail closed to read-only.
    for (const db of [agentDb({ githubTokenProfile: "admin" }), agentDb(null)]) {
      resolve.mockClear();
      await createGitRemoteAuthProvider(db, COMPANY, { agentId: "agent" }, { secrets: withSecret, githubApp: { resolve } })(remote);
      expect(resolve).toHaveBeenCalledWith(COMPANY, { profile: "read-only" });
    }

    const noApp = createGitRemoteAuthProvider(agentDb({ githubTokenProfile: "read-only" }), COMPANY, { agentId: "verifier" }, {
      secrets: withSecret, env: { GITHUB_TOKEN: "env-token" },
      githubApp: { resolve: async () => ({ status: "not_applicable" as const }) },
    });
    await expect(noApp(remote)).rejects.toThrow('profile is "read-only"');
  });

  it("fails closed instead of falling back to the environment when the App is broken", async () => {
    const provider = createGitRemoteAuthProvider(null as never, COMPANY, undefined, {
      secrets: noSecrets,
      env: { GITHUB_TOKEN: "env-token" },
      githubApp: { resolve: async () => ({ status: "unavailable" as const, error: "The GitHub App could not issue an installation token" }) },
    });
    await expect(provider(remote)).rejects.toThrow("could not issue an installation token");
  });
});

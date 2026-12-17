/**
 * Pins the two GitHub credential paths that are not agent token-profile enforcement (APP-2739):
 *
 * - Native PR completion verifies PR state on the server. A run whose own GitHub resolution is
 *   `unavailable` never falls back to the company credential. A run that resolves `absent` (no
 *   identity context, or upstream's unconfigured case: a write-profile run with an identity context
 *   but no managed GitHub identity and no App) verifies with the company credential on the server
 *   only, and that token never reaches the agent. Both `absent` cases are accepted as
 *   server-side-only boundaries (APP-2566 item 2; CTO decision APP-4929, Option A).
 * - The plugin RPC `githubApp.getInstallationToken` returns the company's full App token, but only to a
 *   plugin granted `github.app.token`.
 *
 * It also checks that a restricted-profile (`review`, `read-only`) agent never gets the company's
 * full App token, or any other unscoped token, through a path the agent can reach.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, createDb, heartbeatRuns, issues, runIdentityContexts } from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET, type GitHubTokenProfile } from "@paperclipai/shared";
import { createHostClientHandlers } from "../../../packages/plugins/sdk/src/host-client-factory.js";
import { errorHandler } from "../middleware/index.js";
import { runtimeConnectionIntentRoutes } from "../routes/connection-intents.js";
import { createRuntimeToolsToken } from "../runtime-tools-token.js";
import * as githubFetch from "../services/github-fetch.js";
import * as gitCredentials from "../services/git-credentials.js";
import {
  githubAppInstallationTokenSource,
  type GitHubAppTokenResult,
} from "../services/github-app-installation-credentials.js";
import {
  resolveGitHubCompletionCredentials,
  resolveGitHubOperationCredentials,
} from "../services/github-operation-credentials.js";
import { verifyNativePullRequestCompletion } from "../services/native-runtime/native-pull-request-completion.js";
import { pluginCapabilityValidator } from "../services/plugin-capability-validator.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { githubCredentialsFixture } from "./helpers/github-credentials-fixture.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

/** Every token a company holds that is not scoped to one agent's token profile. */
const COMPANY_CREDENTIAL = "company-credential-token";
const COMPANY_SECRET = "company-secret-token";
const SERVER_ENV = "server-env-token";
const PERSONAL = "test-token-A";
/** The App source mints `ghs_app_<profile>`; `write` and no profile are the full installation token. */
const appToken = (profile: GitHubTokenProfile | "unscoped") => `ghs_app_${profile}`;
const UNSCOPED = [COMPANY_CREDENTIAL, COMPANY_SECRET, SERVER_ENV, PERSONAL, appToken("write"), appToken("unscoped")];

const vault = vi.hoisted(() => ({
  getByName: vi.fn(async (_company: string, name: string) => (name === "GITHUB_TOKEN" ? { id: "secret-id" } : null)),
  resolveUserSecretValue: vi.fn(async (_company: string, input: { responsibleUserId: string }) => ({
    value: `test-token-${input.responsibleUserId}`,
  })),
  resolveSecretValue: vi.fn(async () => "company-secret-token"),
}));
vi.mock("../services/secrets.js", () => ({ secretService: () => vault }));

const report = { artifacts: [{ kind: "pull_request", ref: "https://github.com/example/private-repo/pull/42" }] };

function appResult(profile: GitHubTokenProfile | undefined): GitHubAppTokenResult {
  return {
    status: "available",
    expiresAt: "2026-01-01T01:00:00.000Z",
    appId: "1",
    installationId: "2",
    credential: {
      token: appToken(profile ?? "unscoped"),
      source: "github_app",
      secretName: null,
      githubIdentity: { userId: "4242", login: "example-app[bot]" },
      identitySource: "app",
    },
  };
}

function expectNoUnscopedToken(value: unknown, allowed?: string) {
  const text = JSON.stringify(value);
  for (const token of UNSCOPED) if (token !== allowed) expect(text).not.toContain(token);
}

function authorizations(fetcher: { mock: { calls: unknown[][] } }) {
  return fetcher.mock.calls.map(([, init]) => new Headers((init as RequestInit | undefined)?.headers).get("authorization"));
}

(recoveryPostgresSupport.supported ? describe : describe.skip)("GitHub credential broker boundaries", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  const fixture = githubCredentialsFixture(() => db);
  // The process-wide source is the one every agent-facing path and completion use by default.
  const appSource = githubAppInstallationTokenSource();

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "test-broker-boundary-signing-secret");
    vi.stubEnv("GITHUB_TOKEN", SERVER_ENV);
    temporary = await startRecoveryPostgres("github-broker-boundaries-");
    db = createDb(temporary.connectionString);
  }, 30_000);
  afterAll(async () => {
    await db?.$client.end();
    await temporary?.cleanup();
    vi.unstubAllEnvs();
  });
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  async function seed(profile?: GitHubTokenProfile) {
    const binding = await fixture.seed();
    await db.update(heartbeatRuns).set({ nativeIssueId: binding.issueId, runtimeMode: "native" })
      .where(eq(heartbeatRuns.id, binding.runId));
    await db.update(issues).set({ status: "in_progress", assigneeAgentId: binding.agentId })
      .where(eq(issues.id, binding.issueId));
    if (profile) {
      await db.update(agents).set({ permissions: { githubTokenProfile: profile } }).where(eq(agents.id, binding.agentId));
    }
    return binding;
  }

  function stubCompanyCredential() {
    return vi.spyOn(gitCredentials, "resolveGitHubApiCredential")
      .mockResolvedValue({ token: COMPANY_CREDENTIAL, source: "company_secret", secretName: "GH_TOKEN" });
  }

  function stubApp(available = true) {
    return vi.spyOn(appSource, "resolve").mockImplementation(async (_companyId, options) =>
      available ? appResult(options?.profile) : { status: "not_applicable" });
  }

  function stubMerged() {
    return vi.spyOn(githubFetch, "ghFetch").mockImplementation(async () => Response.json({ state: "closed", merged: true }));
  }

  describe("native PR completion", () => {
    const failClosed: Array<[string, (binding: Awaited<ReturnType<typeof seed>>) => Promise<unknown>]> = [
      ["its managed grant is revoked", async binding => {
        const grant = await fixture.grant(binding, "A");
        const { connectionGrants } = await import("@paperclipai/db");
        await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, grant.id));
      }],
      ["its credential store fails", async binding => {
        await fixture.grant(binding, "A");
        // Once for the direct resolution, once for the completion check.
        vault.resolveUserSecretValue.mockRejectedValueOnce(new Error("provider outage"))
          .mockRejectedValueOnce(new Error("provider outage"));
      }],
      ["the company's GitHub App cannot mint a token", async () => {
        vi.spyOn(appSource, "resolve").mockResolvedValue({ status: "unavailable", error: "App unavailable" });
      }],
      ["its task is quarantined as low trust", async binding => {
        await fixture.grant(binding, "A");
        await db.update(issues)
          .set({ sourceTrust: { preset: LOW_TRUST_REVIEW_PRESET, disposition: "quarantined", sourceIssueId: binding.issueId } })
          .where(eq(issues.id, binding.issueId));
      }],
      ["its agent has the review profile and the company has no App", async binding => {
        await fixture.grant(binding, "A");
        await db.update(agents).set({ permissions: { githubTokenProfile: "review" } }).where(eq(agents.id, binding.agentId));
        stubApp(false);
      }],
      ["its agent has the read-only profile and the company has no App", async binding => {
        await fixture.grant(binding, "A");
        await db.update(agents).set({ permissions: { githubTokenProfile: "read-only" } }).where(eq(agents.id, binding.agentId));
        stubApp(false);
      }],
    ];

    it.each(failClosed)("does not fall back to the company credential for an identity-context run when %s", async (_name, arrange) => {
      const binding = await seed();
      await arrange(binding);
      const fallback = stubCompanyCredential();
      const fetcher = stubMerged();

      const credential = await resolveGitHubCompletionCredentials(db, binding);
      expect(credential.status).toBe("unavailable");
      expect(credential.env).toEqual({});
      await expect(verifyNativePullRequestCompletion(db, binding, report)).rejects.toThrow("not been verified as merged");

      expect(fallback).not.toHaveBeenCalled();
      expect(vault.getByName).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
    });

    it.each(["review", "read-only"] as const)(
      "verifies a %s-profile run with its down-scoped App token, never the company credential",
      async profile => {
        const binding = await seed(profile);
        await fixture.grant(binding, "A");
        const app = stubApp();
        const fallback = stubCompanyCredential();
        const fetcher = stubMerged();

        expect(await verifyNativePullRequestCompletion(db, binding, report)).toEqual(new Set(["example/private-repo#42"]));
        expect(authorizations(fetcher)).toEqual([`Bearer ${appToken(profile)}`]);
        expect(app.mock.calls).toEqual([[binding.companyId, { profile }]]);
        expect(fallback).not.toHaveBeenCalled();
        expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
      },
    );

    it("uses the company credential only on the server, for a run with no identity context", async () => {
      const binding = await seed();
      await db.update(heartbeatRuns).set({ activeIdentityContextId: null }).where(eq(heartbeatRuns.id, binding.runId));
      await db.delete(runIdentityContexts).where(eq(runIdentityContexts.runId, binding.runId));
      const fallback = stubCompanyCredential();
      const fetcher = stubMerged();

      expect(await resolveGitHubCompletionCredentials(db, binding)).toEqual({ status: "absent", env: {} });
      const verified = await verifyNativePullRequestCompletion(db, binding, report);
      expect(verified).toEqual(new Set(["example/private-repo#42"]));
      expect(fallback).toHaveBeenCalledTimes(1);
      expect(authorizations(fetcher)).toEqual([`Bearer ${COMPANY_CREDENTIAL}`]);

      // The result carries PR keys only, nothing about the run records the token, and the
      // agent-facing broker refuses the run outright.
      expectNoUnscopedToken([...verified]);
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, binding.runId));
      expectNoUnscopedToken(run);
      await expect(resolveGitHubOperationCredentials(db, binding)).rejects.toThrow("predates managed GitHub credentials");
    });

    it("keeps a fallback for an unconfigured identity-context run on the server, and gives the agent nothing", async () => {
      // Upstream behaviour (accepted as a server-side-only boundary per CTO decision APP-4929,
      // Option A): a write-profile run with no managed identity and no App resolves `absent`,
      // so completion verifies with the company credential on the server. The agent's own broker
      // returns `absent` with no token for the same run.
      const binding = await seed();
      stubApp(false);
      stubCompanyCredential();
      const fetcher = stubMerged();

      await verifyNativePullRequestCompletion(db, binding, report);
      expect(authorizations(fetcher)).toEqual([`Bearer ${COMPANY_CREDENTIAL}`]);
      const agentView = await resolveGitHubOperationCredentials(db, binding);
      expect(agentView).toMatchObject({ status: "absent", env: {} });
      expectNoUnscopedToken(agentView);
      const history = await db.select().from(runIdentityContexts).where(eq(runIdentityContexts.runId, binding.runId));
      expectNoUnscopedToken(history);
    });
  });

  describe.each(["review", "read-only"] as const)("a %s-profile run", profile => {
    async function arrange() {
      const binding = await seed(profile);
      // The run has every unscoped source available: a personal connection, a company
      // secret, a server environment token and the company's full App token.
      await fixture.grant(binding, "A");
      await fixture.switchTo(binding, "A");
      return binding;
    }

    function expectOnlyScopedAppCalls(app: ReturnType<typeof stubApp>, companyId: string) {
      expect(app).toHaveBeenCalled();
      for (const call of app.mock.calls) expect(call).toEqual([companyId, { profile }]);
    }

    it("gets only its down-scoped App token from the runtime credentials route", async () => {
      const binding = await arrange();
      const app = stubApp();
      const server = express();
      server.use(express.json());
      server.use(runtimeConnectionIntentRoutes(db));
      server.use(errorHandler);
      const token = createRuntimeToolsToken({ ...binding, responsibleUserId: "A", scope: "github_credentials" })!.token;

      const response = await request(server).post("/runtime-tools/github/credentials")
        .set("Authorization", `Bearer ${token}`).send({ tokenProfile: "write" });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ status: "available", source: "app", tokenProfile: profile });
      expect(response.body.env.GH_TOKEN).toBe(appToken(profile));
      expectNoUnscopedToken(response.body, appToken(profile));
      expectOnlyScopedAppCalls(app, binding.companyId);
      expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
      expect(vault.getByName).not.toHaveBeenCalled();
    });

    it("gets no token at all from the runtime broker when the company has no App", async () => {
      const binding = await arrange();
      stubApp(false);
      const result = await resolveGitHubOperationCredentials(db, binding);
      // "unavailable", not "absent": absent would let git fall back to legacy tokens.
      expect(result).toMatchObject({ status: "unavailable", source: "app", env: {} });
      expectNoUnscopedToken(result);
    });

    it("gets only its down-scoped App token for git remotes, with or without an identity context", async () => {
      const binding = await arrange();
      for (const withContext of [true, false]) {
        if (!withContext) {
          await db.update(heartbeatRuns).set({ activeIdentityContextId: null }).where(eq(heartbeatRuns.id, binding.runId));
        }
        const app = stubApp();
        const auth = gitCredentials.createGitRemoteAuthProvider(db, binding.companyId, {
          issueId: binding.issueId, heartbeatRunId: binding.runId, agentId: binding.agentId, responsibleUserId: "A",
        });
        const invocation = await auth("https://github.com/example/private-repo.git");
        expect(invocation?.env[gitCredentials.GIT_CREDENTIAL_TOKEN_ENV_KEY]).toBe(appToken(profile));
        expectNoUnscopedToken(invocation, appToken(profile));
        expectOnlyScopedAppCalls(app, binding.companyId);
        expect(vault.getByName).not.toHaveBeenCalled();
        app.mockRestore();
      }
    });

    it("gets no git remote token when the company has no App, even with legacy sources present", async () => {
      const binding = await arrange();
      await db.update(heartbeatRuns).set({ activeIdentityContextId: null }).where(eq(heartbeatRuns.id, binding.runId));
      stubApp(false);
      const auth = gitCredentials.createGitRemoteAuthProvider(db, binding.companyId, {
        issueId: binding.issueId, heartbeatRunId: binding.runId, agentId: binding.agentId, responsibleUserId: "A",
      });
      await expect(auth("https://github.com/example/private-repo.git")).rejects.toThrow(`"${profile}"`);
      expect(vault.getByName).not.toHaveBeenCalled();
      expect(vault.resolveSecretValue).not.toHaveBeenCalled();
    });
  });
});

describe("plugin RPC githubApp.getInstallationToken", () => {
  const COMPANY = randomUUID();
  const METHOD = "githubApp.getInstallationToken";

  function handlersFor(capabilities: string[]) {
    const resolve = vi.fn(async (_companyId: string, options?: { profile?: GitHubTokenProfile }) => appResult(options?.profile));
    const eventBus = { forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn() }) } as never;
    const services = buildHostServices({} as never, "plugin-record-id", "example.github", eventBus, undefined, {
      githubAppTokens: { resolve },
    });
    const handlers = createHostClientHandlers({ pluginId: "example.github", capabilities: capabilities as never, services });
    return { resolve, call: () => handlers[METHOD]({}, { invocationScope: { companyId: COMPANY } }) };
  }

  it("requires exactly the github.app.token capability on the server", () => {
    const validator = pluginCapabilityValidator();
    expect(validator.getRequiredCapabilities(METHOD)).toEqual(["github.app.token"]);
    const manifest = (capabilities: string[]) => ({ id: "example.github", capabilities }) as never;
    expect(validator.checkOperation(manifest([]), METHOD)).toMatchObject({ allowed: false, missing: ["github.app.token"] });
    expect(validator.checkOperation(manifest(["github.app.token"]), METHOD)).toMatchObject({ allowed: true });
  });

  it.each([
    ["no capabilities", []],
    ["agent tools and secret references", ["agent.tools.register", "secrets.read-ref", "http.outbound"]],
    ["the other GitHub capabilities", [
      "github.app.webhooks.verify", "github.approvals.token", "github.push-provenance.record",
      "github.push-provenance.read", "projects.git-credentials",
    ]],
  ])("refuses a plugin with %s before minting a token", async (_name, capabilities) => {
    const { resolve, call } = handlersFor(capabilities);
    await expect(call()).rejects.toThrow(/github\.app\.token/);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("mints the invocation company's full App token only for a plugin granted github.app.token", async () => {
    const { resolve, call } = handlersFor(["github.app.token"]);
    await expect(call()).resolves.toMatchObject({ token: appToken("unscoped"), companyId: COMPANY });
    expect(resolve.mock.calls).toEqual([[COMPANY]]);
  });
});

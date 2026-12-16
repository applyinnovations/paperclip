import express from "express";
import type { Auth } from "better-auth";
import { createHash, randomUUID } from "node:crypto";
import request from "supertest";
import { eq, notLike, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { authAccounts, authSessions, authUsers, authVerifications, companies, companyMemberships, createDb, instanceUserRoles, invites } from "@paperclipai/db";
import { createBetterAuthHandler, createBetterAuthInstance, resolveBetterAuthSession } from "../auth/better-auth.js";
import { actorMiddleware } from "../middleware/auth.js";
import { assertCompanyAccess } from "../routes/authz.js";
import { accessRoutes } from "../routes/access.js";
import { errorHandler } from "../middleware/error-handler.js";
import type { Config } from "../config.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { startOidcProvider } from "./helpers/oidc-provider.js";
import { oidcProviderReady } from "../auth/oidc-status.js";
import { registerOidcDiscoveryWork } from "../auth/oidc-discovery-work.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { assertOidcIssuerBinding, boundOidcIssuer, oidcIssuerBindingId } from "../auth/oidc-issuer-binding.js";

const ORIGIN = "http://127.0.0.1:41999";
const PASSWORD = "correct-horse-battery-staple";
const support = await getEmbeddedPostgresTestSupport();
const run = support.supported ? describe : describe.skip;

function cookies(response: request.Response): string {
  const raw = response.headers["set-cookie"];
  return (Array.isArray(raw) ? raw : raw ? [raw] : []).map((value) => value.split(";", 1)[0]).join("; ");
}

run("OIDC through Better Auth and migrated PostgreSQL", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let provider: Awaited<ReturnType<typeof startOidcProvider>>;
  let db: ReturnType<typeof createDb>;
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-oidc-");
    db = createDb(database.connectionString);
    provider = await startOidcProvider();
  }, 90_000);
  afterAll(async () => {
    await provider?.close();
    await database?.cleanup();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  });
  beforeEach(async () => {
    await db.execute(sql`set client_min_messages to warning`);
    await db.execute(sql`truncate "session", "account", "verification", "user", "instance_user_roles", "company_memberships", "companies", "invites" cascade`);
    process.env.BETTER_AUTH_SECRET = "paperclip-oidc-test-session-secret-only";
    process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = "false";
    for (const key of Object.keys(process.env)) if (key.startsWith("PAPERCLIP_AUTH_OIDC_")) delete process.env[key];
    process.env.PAPERCLIP_AUTH_OIDC_ISSUER = provider.issuer;
    process.env.PAPERCLIP_AUTH_OIDC_CLIENT_ID = "test-client";
    process.env.PAPERCLIP_AUTH_OIDC_CLIENT_SECRET = "test-client-secret";
    delete process.env.PAPERCLIP_AUTH_OIDC_CLIENT_SECRET_FILE;
    provider.state.email = "person@example.test";
    provider.state.sub = "person-subject";
    provider.state.emailVerified = true;
    provider.state.claims = {};
    provider.state.wrongSignature = false;
    provider.state.missingToken = false;
    provider.state.discoveryIssuer = undefined;
    provider.state.outage = false;
    provider.state.tokenRequests = 0;
    provider.state.stallDiscovery = false;
    provider.state.endpointQuery = false;
    provider.state.authMethod = "client_secret_basic";
  });

  function app(disableSignUp = false, disablePasswordLogin = false, oidcRetry?: { initialDelayMs: number; maxDelayMs: number }) {
    const config = { deploymentMode: "authenticated", deploymentExposure: "private", authBaseUrlMode: "explicit",
      authPublicBaseUrl: ORIGIN, authDisableSignUp: disableSignUp, authDisablePasswordLogin: disablePasswordLogin,
      allowedHostnames: ["127.0.0.1"], port: 41999 } as Config;
    const auth = createBetterAuthInstance(db, config, [ORIGIN], { oidcRetry });
    const api = express();
    api.locals.auth = auth;
    api.all("/api/auth/{*authPath}", createBetterAuthHandler(auth));
    api.use(express.json());
    api.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: (req) => resolveBetterAuthSession(auth, req) }));
    api.get("/actor", (req, res) => res.json(req.actor));
    api.get("/company", (req, res) => { assertCompanyAccess(req, "22222222-2222-4222-8222-222222222222"); res.json({ ok: true }); });
    api.use("/api", accessRoutes(db, { deploymentMode: "authenticated", deploymentExposure: "private", bindHost: "127.0.0.1", allowedHostnames: ["127.0.0.1"] }));
    api.use(errorHandler);
    return api;
  }
  async function start(api: express.Express, session = "", linkPassword?: string) {
    const response = await request(api).post(`/api/auth/${linkPassword === undefined ? "sign-in/social" : "link-social"}`)
      .set("origin", ORIGIN).set("cookie", session).send({ provider: "oidc", callbackURL: "/invite/test-invite",
        errorCallbackURL: "/auth?error=oidc", disableRedirect: true,
        ...(linkPassword === undefined ? {} : { additionalData: { password: linkPassword, serverContext: { forged: true } } }) });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const authorization = await fetch(response.body.url, { redirect: "manual" });
    expect(authorization.status).toBe(302);
    const target = new URL(authorization.headers.get("location")!);
    return { target, cookie: [session, cookies(response)].filter(Boolean).join("; ") };
  }
  const complete = (api: express.Express, flow: Awaited<ReturnType<typeof start>>, cookie = flow.cookie) =>
    request(api).get(`${flow.target.pathname}${flow.target.search}`).set("cookie", cookie);
  // OAuth state rows, without the durable issuer binding row (APP-2737).
  const oauthStates = () => db.select().from(authVerifications).where(notLike(authVerifications.id, oidcIssuerBindingId("%")));
  const passwordSignup = (api: express.Express) => request(api).post("/api/auth/sign-up/email").set("origin", ORIGIN)
    .send({ name: "Local Person", email: "person@example.test", password: PASSWORD });


  it.each(["sign-in/social", "link-social"])("rejects caller-owned authorization inputs on %s", async (endpoint) => {
    const api = app();
    const local = await passwordSignup(api);
    const context = await (api.locals.auth as Auth).$context;
    const verify = vi.spyOn(context.password, "verify");
    try {
      for (const authorization of [
        { scopes: ["offline_access", "privileged.read"] }, { scopes: ["openid offline_access"] },
        { scopes: "offline_access" }, { scopes: [] }, { scopes: null },
        { additionalParams: { resource: "https://resource.example.test" } },
        { additionalParams: { audience: "privileged-api" } },
        { additionalParams: { prompt: "consent" } },
        { additionalParams: { access_type: "offline" } },
        { additionalParams: { scope: "openid privileged.read" } },
        { additionalParams: {} }, { additionalParams: null },
      ]) {
        const response = await request(api).post(`/api/auth/${endpoint}`).set("origin", ORIGIN).set("cookie", cookies(local))
          .send({ provider: "oidc", callbackURL: "/", additionalData: { password: PASSWORD }, ...authorization });
        expect(response.status, JSON.stringify(authorization)).toBe(400);
        expect(response.body.url).toBeUndefined();
      }
      expect(verify).not.toHaveBeenCalled();
      expect(await oauthStates()).toHaveLength(0);
    } finally { verify.mockRestore(); }
  });

  it.each(["get-access-token", "refresh-token", "account-info"])("denies %s for stored provider credentials", async (endpoint) => {
    const api = app();
    const login = await complete(api, await start(api));
    const session = cookies(login);
    const account = (await db.select().from(authAccounts))[0];
    await db.update(authAccounts).set({
      accessToken: "legacy-access-sentinel", refreshToken: "legacy-refresh-sentinel", idToken: "legacy-id-sentinel",
      accessTokenExpiresAt: new Date(Date.now() + 60_000), refreshTokenExpiresAt: new Date(Date.now() + 60_000),
    }).where(eq(authAccounts.id, account.id));
    const tokenRequests = provider.state.tokenRequests;
    for (const selector of [
      { accountId: account.id }, { useAccountCookie: true }, { accountId: randomUUID() },
      { accountId: account.id, providerId: "different-provider" }, { accountId: account.id, userId: randomUUID() },
    ]) {
      const response = endpoint === "account-info"
        ? await request(api).get(`/api/auth/${endpoint}`).set("cookie", session).query(selector)
        : await request(api).post(`/api/auth/${endpoint}`).set("origin", ORIGIN).set("cookie", session).send(selector);
      expect(response.status).toBe(403);
      expect(JSON.stringify(response.body)).not.toContain("legacy-");
    }
    if (endpoint === "account-info") {
      expect((await request(api).get(`/api/auth/account-info?accountId=${account.id}&accountId=${account.id}`)
        .set("cookie", session)).status).toBe(403);
    }
    expect(provider.state.tokenRequests).toBe(tokenRequests);
    const accounts = await request(api).get("/api/auth/list-accounts").set("cookie", session);
    expect(accounts.status).toBe(200);
    expect(JSON.stringify(accounts.body)).not.toContain("legacy-");
    expect((await request(api).get("/actor").set("cookie", session)).body.source).toBe("session");
  });

  it("rate limits linking password verification before a fourth credential attempt", async () => {
    process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = "true";
    const api = app();
    const local = await passwordSignup(api);
    expect(local.status).toBe(200);
    const context = await (api.locals.auth as Auth).$context;
    const verify = vi.spyOn(context.password, "verify");
    const clock = vi.spyOn(Date, "now");
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const response = await request(api).post("/api/auth/link-social").set("origin", ORIGIN).set("cookie", cookies(local))
          .send({ provider: "oidc", callbackURL: "/", additionalData: { password: "wrong-password" } });
        expect(response.status).toBe(attempt < 3 ? 401 : 429);
      }
      expect(verify).toHaveBeenCalledTimes(3);
      for (let attempt = 0; attempt < 4; attempt++) {
        const response = await request(api).post("/api/auth/sign-in/email").set("origin", ORIGIN)
          .send({ email: "person@example.test", password: "wrong-password" });
        expect(response.status).toBe(attempt < 3 ? 401 : 429);
      }
      expect(verify).toHaveBeenCalledTimes(6);
      clock.mockReturnValue(Date.now() + 11_000);
      await start(api, cookies(local), PASSWORD);
      expect(verify).toHaveBeenCalledTimes(7);
    } finally { clock.mockRestore(); verify.mockRestore(); }
  });


  it("honors an explicit rate-limit disable override for linking", async () => {
    process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = "false";
    const api = app();
    const local = await passwordSignup(api);
    const context = await (api.locals.auth as Auth).$context;
    const verify = vi.spyOn(context.password, "verify");
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const response = await request(api).post("/api/auth/link-social").set("origin", ORIGIN).set("cookie", cookies(local))
          .send({ provider: "oidc", callbackURL: "/", additionalData: { password: "wrong-password" } });
        expect(response.status).toBe(401);
      }
      expect(verify).toHaveBeenCalledTimes(4);
    } finally { verify.mockRestore(); }
  });

  it("creates an issuer/subject account and session without company or admin grants", async () => {
    const api = app();
    const metadata = await request(api).get("/api/auth/oidc/provider");
    expect(metadata.body).toEqual({ provider: { providerId: "oidc", displayName: "OpenID Connect" } });
    const flow = await start(api);
    expect(provider.state.lastAuthorization?.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/oidc`);
    expect(provider.state.lastAuthorization?.get("scope")?.split(" ")).toEqual(expect.arrayContaining(["openid", "profile", "email"]));
    const response = await complete(api, flow);
    expect(response.status).toBe(302);
    expect(response.headers.location).toContain("/invite/test-invite");
    const accounts = await db.select().from(authAccounts);
    expect(accounts).toHaveLength(1);
    // Better Auth 1.7.16 dropped `accountIssuer`; upstream 0465 keys accounts on (provider_id, account_id).
    // The issuer binds discovery, ID-token verification and `provider.issuer` instead (APP-1766), and is
    // recorded on the account so an issuer change under the same provider ID is refused (APP-2737).
    expect(accounts[0]).toMatchObject({ providerId: "oidc", accountId: "person-subject", issuer: provider.issuer });
    expect(await db.select().from(companyMemberships)).toHaveLength(0);
    expect(await db.select().from(instanceUserRoles)).toHaveLength(0);
    const session = cookies(response);
    expect(session).toContain("session_token");
    expect([response.headers["set-cookie"]].flat().join(";")).toContain("HttpOnly");
    expect([response.headers["set-cookie"]].flat().join(";")).toContain("SameSite=Lax");
    const actor = await request(api).get("/actor").set("cookie", session);
    expect(actor.body).toMatchObject({ type: "board", source: "session", isInstanceAdmin: false, companyIds: [] });
    expect((await request(api).get("/company").set("cookie", session)).status).toBe(403);
  });

  it("preserves query parameters on discovered OIDC endpoints", async () => {
    provider.state.endpointQuery = true;
    const api = app();
    const flow = await start(api);
    expect(provider.state.lastAuthorization?.get("tenant")).toBe("example");
    expect((await complete(api, flow)).headers.location).toContain("/invite/test-invite");
    expect(await db.select().from(authSessions)).toHaveLength(1);
  });

  it("supports providers that require client_secret_post", async () => {
    provider.state.authMethod = "client_secret_post";
    process.env.PAPERCLIP_AUTH_OIDC_TOKEN_ENDPOINT_AUTH_METHOD = "client_secret_post";
    const api = app();
    expect((await complete(api, await start(api))).headers.location).toContain("/invite/test-invite");
    expect(await db.select().from(authSessions)).toHaveLength(1);
  });

  it.each([
    ["issuer", { iss: "https://other.example.test" }], ["audience", { aud: "other-client" }],
    ["expiry", { exp: 1 }], ["nonce", { nonce: "wrong-nonce" }],
    ["authorized party", { aud: ["test-client", "other-client"], azp: "other-client" }],
  ])("rejects an ID token with the wrong %s", async (_name, claims) => {
    provider.state.claims = claims;
    const api = app();
    const response = await complete(api, await start(api));
    expect(response.headers.location).toContain("error=");
    expect(await db.select().from(authUsers)).toHaveLength(0);
    expect(await db.select().from(authSessions)).toHaveLength(0);
  });

  it.each(["signature", "missing id token", "unverified email"])("rejects %s", async (failure) => {
    provider.state.wrongSignature = failure === "signature";
    provider.state.missingToken = failure === "missing id token";
    provider.state.emailVerified = failure !== "unverified email";
    const api = app();
    const response = await complete(api, await start(api));
    expect(response.headers.location).toContain("error=");
    expect(await db.select().from(authSessions)).toHaveLength(0);
  });

  it("requires browser-bound state and refuses callback replay", async () => {
    const api = app();
    const missingCookie = await start(api);
    const rejected = await complete(api, missingCookie, "");
    expect(rejected.headers.location).toContain("error=");
    expect(provider.state.tokenRequests).toBe(0);
    const flow = await start(api);
    const response = await complete(api, flow);
    expect(response.headers.location).toContain("/invite/test-invite");
    const replay = await complete(api, flow);
    expect(replay.headers.location).toContain("error=");
    expect(await db.select().from(authSessions)).toHaveLength(1);
  });

  it("rejects login CSRF, foreign return URLs and client-supplied ID tokens", async () => {
    const api = app();
    for (const [body, status] of [[{ callbackURL: "https://evil.example/" }, 403], [{ errorCallbackURL: "https://evil.example/" }, 403],
      [{ idToken: { token: "forged" } }, 400]] as const) {
      const response = await request(api).post("/api/auth/sign-in/social").set("origin", ORIGIN)
        .send({ provider: "oidc", callbackURL: "/", ...body });
      expect(response.status).toBe(status);
    }
    const csrf = await request(api).post("/api/auth/sign-in/social").set("origin", "https://evil.example")
      .send({ provider: "oidc", callbackURL: "/" });
    expect(csrf.status).toBe(403);
  });

  it("does not link by email; requires password-confirmed session-bound linking", async () => {
    const api = app();
    const local = await passwordSignup(api);
    expect(local.status).toBe(200);
    const collision = await complete(api, await start(api));
    expect(collision.headers.location).toContain("account_not_linked");
    expect(await db.select().from(authAccounts)).toHaveLength(1);
    const failed = await request(api).post("/api/auth/link-social").set("origin", ORIGIN).set("cookie", cookies(local))
      .send({ provider: "oidc", callbackURL: "/", additionalData: { password: "wrong" } });
    expect(failed.status).toBe(401);
    const flow = await start(api, cookies(local), PASSWORD);
    const storedState = JSON.stringify(await oauthStates());
    expect(storedState).not.toContain(PASSWORD);
    expect(storedState).not.toContain("forged");
    const linked = await complete(api, flow);
    expect(linked.headers.location).toContain("/invite/test-invite");
    expect(await db.select().from(authUsers)).toHaveLength(1);
    expect(await db.select().from(authAccounts)).toHaveLength(2);
    const again = await complete(api, await start(api));
    expect(again.headers.location).toContain("/invite/test-invite");
    const passwordSignIn = await request(api).post("/api/auth/sign-in/email").set("origin", ORIGIN)
      .send({ email: "person@example.test", password: PASSWORD });
    expect(passwordSignIn.status).toBe(200);
  });

  it("refuses a linking callback after the initiating session is revoked", async () => {
    const api = app();
    const local = await passwordSignup(api);
    const flow = await start(api, cookies(local), PASSWORD);
    await db.delete(authSessions);
    const response = await complete(api, flow);
    // Better Auth 1.7.16 refuses a link without a live session before our validateUserInfo
    // check runs, so either refusal code is accepted; no account may be linked.
    expect(response.headers.location).toMatch(/error=(link_reauthentication_required|unable_to_link_account)/);
    expect(response.headers.location).not.toContain("/invite/test-invite");
    expect(await db.select().from(authAccounts)).toHaveLength(1);
  });

  it("refuses linking from another session of the same user", async () => {
    const api = app();
    const local = await passwordSignup(api);
    const flow = await start(api, cookies(local), PASSWORD);
    const otherSession = await request(api).post("/api/auth/sign-in/email").set("origin", ORIGIN)
      .send({ email: "person@example.test", password: PASSWORD });
    expect(otherSession.status).toBe(200);
    const stateCookies = flow.cookie.split("; ").filter((cookie) => !cookie.includes("session_token="));
    const response = await complete(api, flow, [...stateCookies, cookies(otherSession)].join("; "));
    expect(response.headers.location).toContain("link_reauthentication_required");
    expect(await db.select().from(authAccounts)).toHaveLength(1);
  });

  it("expires password confirmation after five minutes", async () => {
    const api = app();
    const local = await passwordSignup(api);
    const flow = await start(api, cookies(local), PASSWORD);
    const states = await oauthStates();
    expect(states).toHaveLength(1);
    const state = JSON.parse(states[0].value);
    state.serverContext.paperclipOidcLink.confirmedAt = Date.now() - 5 * 60_000 - 1;
    await db.update(authVerifications).set({ value: JSON.stringify(state) }).where(eq(authVerifications.id, states[0].id));
    const response = await complete(api, flow);
    expect(response.headers.location).toContain("link_reauthentication_required");
    expect(await db.select().from(authAccounts)).toHaveLength(1);
  });

  it("keeps disabled signup closed even when a callback returns to an invitation", async () => {
    const api = app(true);
    const response = await complete(api, await start(api));
    expect(response.headers.location).toContain("signup_disabled");
    expect(await db.select().from(authUsers)).toHaveLength(0);
  });

  it("accepts a company invite only through the existing invite route", async () => {
    const api = app();
    const company = (await db.insert(companies).values({ name: "Inviting company", issuePrefix: "OIDC" }).returning())[0];
    const token = randomUUID();
    await db.insert(invites).values({ companyId: company.id, inviteType: "company_join", allowedJoinTypes: "human",
      tokenHash: createHash("sha256").update(token).digest("hex"), defaultsPayload: { human: { role: "viewer" } }, expiresAt: new Date(Date.now() + 60_000) });
    const login = await complete(api, await start(api));
    expect(await db.select().from(companyMemberships)).toHaveLength(0);
    const accepted = await request(api).post(`/api/invites/${token}/accept`).set("cookie", cookies(login)).send({ requestType: "human" });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    expect(await db.select().from(companyMemberships)).toMatchObject([{ companyId: company.id, membershipRole: "viewer", status: "active" }]);
    expect(await db.select().from(instanceUserRoles)).toHaveLength(0);
  });

  it("bootstraps a local admin, closes signup, and explicitly links OIDC without losing password recovery", async () => {
    const local = await passwordSignup(app());
    expect(local.status).toBe(200);
    const api = app(true);
    const token = randomUUID();
    await db.insert(invites).values({ inviteType: "bootstrap_ceo", allowedJoinTypes: "human",
      tokenHash: createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 60_000) });
    const accepted = await request(api).post(`/api/invites/${token}/accept`).set("cookie", cookies(local)).send({ requestType: "human" });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    expect(accepted.body.bootstrapAccepted).toBe(true);
    expect(await db.select().from(instanceUserRoles)).toHaveLength(1);
    expect((await complete(api, await start(api, cookies(local), PASSWORD))).headers.location).toContain("/invite/test-invite");
    const login = await complete(api, await start(api));
    const actor = await request(api).get("/actor").set("cookie", cookies(login));
    expect(actor.body.isInstanceAdmin).toBe(true);
    expect(await db.select().from(authUsers)).toHaveLength(1);
    expect((await request(api).post("/api/auth/sign-in/email").set("origin", ORIGIN)
      .send({ email: "person@example.test", password: PASSWORD })).status).toBe(200);
  });

  it("invalidates the local session on logout and rejects logout CSRF", async () => {
    const api = app();
    const response = await complete(api, await start(api));
    const session = cookies(response);
    const csrf = await request(api).post("/api/auth/sign-out").set("origin", "https://evil.example").set("cookie", session).send({});
    expect(csrf.status).toBe(403);
    expect(await db.select().from(authSessions)).toHaveLength(1);
    const logout = await request(api).post("/api/auth/sign-out").set("origin", ORIGIN).set("cookie", session).send({});
    expect(logout.status).toBe(200);
    expect(await db.select().from(authSessions)).toHaveLength(0);
    expect((await request(api).get("/actor").set("cookie", session)).body.type).toBe("none");
  });

  it.each(["outage", "issuer mismatch"])("keeps password recovery available during discovery %s", async (failure) => {
    provider.state.outage = failure === "outage";
    provider.state.discoveryIssuer = failure === "issuer mismatch" ? "https://wrong.example.test" : undefined;
    const api = app();
    expect((await request(api).get("/api/auth/oidc/provider")).body).toEqual({ provider: null, unavailable: true });
    expect((await passwordSignup(api)).status).toBe(200);
    expect((await request(api).post("/api/auth/sign-in/email").set("origin", ORIGIN)
      .send({ email: "person@example.test", password: PASSWORD })).status).toBe(200);
  });

  describe("issuer binding", () => {
    let rotated: Awaited<ReturnType<typeof startOidcProvider>>;
    beforeAll(async () => { rotated = await startOidcProvider(); });
    afterAll(async () => { await rotated?.close(); });
    const oidcIssuers = async () => (await db.select({ issuer: authAccounts.issuer }).from(authAccounts)
      .where(eq(authAccounts.providerId, "oidc"))).map((row) => row.issuer);

    it("refuses OIDC when the issuer changes under an existing provider ID", async () => {
      const original = app();
      expect((await complete(original, await start(original))).status).toBe(302);
      expect(await oidcIssuers()).toEqual([provider.issuer]);

      process.env.PAPERCLIP_AUTH_OIDC_ISSUER = rotated.issuer;
      const api = app();
      expect((await request(api).get("/api/auth/oidc/provider")).body).toEqual({ provider: null, unavailable: true });
      const signIn = await request(api).post("/api/auth/sign-in/social").set("origin", ORIGIN)
        .send({ provider: "oidc", callbackURL: "/", disableRedirect: true });
      expect(signIn.status).not.toBe(200);
      expect(signIn.body.url).toBeUndefined();
      expect(await oidcIssuers()).toEqual([provider.issuer]);

      const config = { deploymentMode: "authenticated", deploymentExposure: "private", authBaseUrlMode: "explicit",
        authPublicBaseUrl: ORIGIN, authDisableSignUp: false, authDisablePasswordLogin: true,
        allowedHostnames: ["127.0.0.1"], port: 41999 } as Config;
      await expect(createBetterAuthInstance(db, config, [ORIGIN]).ready())
        .rejects.toThrow(`OIDC provider ID "oidc" is bound to issuer ${provider.issuer}`);

      // A new issuer under a new provider ID is a separate identity namespace.
      process.env.PAPERCLIP_AUTH_OIDC_PROVIDER_ID = "oidc-rotated";
      expect((await request(app()).get("/api/auth/oidc/provider")).body)
        .toEqual({ provider: { providerId: "oidc-rotated", displayName: "OpenID Connect" } });
    });

    it("refuses OIDC when accounts written before migration 0465 record a different issuer", async () => {
      const now = new Date();
      await db.insert(authUsers).values({ id: "legacy-user", name: "Legacy", email: "legacy@example.test", emailVerified: true, createdAt: now, updatedAt: now });
      await db.insert(authAccounts).values({ id: "legacy-account", userId: "legacy-user", providerId: "oidc",
        accountId: "person-subject", issuer: rotated.issuer, createdAt: now, updatedAt: now });
      const api = app();
      expect((await request(api).get("/api/auth/oidc/provider")).body).toEqual({ provider: null, unavailable: true });
      expect(await oidcIssuers()).toEqual([rotated.issuer]);
    });

    it("binds accounts that recorded no issuer to the issuer configured when the check first runs", async () => {
      const now = new Date();
      await db.insert(authUsers).values({ id: "unbound-user", name: "Unbound", email: "unbound@example.test", emailVerified: true, createdAt: now, updatedAt: now });
      await db.insert(authAccounts).values({ id: "unbound-account", userId: "unbound-user", providerId: "oidc",
        accountId: "person-subject", issuer: null, createdAt: now, updatedAt: now });
      expect((await request(app()).get("/api/auth/oidc/provider")).body)
        .toEqual({ provider: { providerId: "oidc", displayName: "OpenID Connect" } });
      expect(await oidcIssuers()).toEqual([provider.issuer]);

      process.env.PAPERCLIP_AUTH_OIDC_ISSUER = rotated.issuer;
      expect((await request(app()).get("/api/auth/oidc/provider")).body).toEqual({ provider: null, unavailable: true });
      expect(await oidcIssuers()).toEqual([provider.issuer]);
    });

    it("binds an empty provider ID at startup, so a second issuer cannot reach the first issuer's users", async () => {
      // Instances A (issuer A) and B (issuer B) share the database; the provider ID has no account yet.
      const a = app();
      expect((await request(a).get("/api/auth/oidc/provider")).body)
        .toEqual({ provider: { providerId: "oidc", displayName: "OpenID Connect" } });

      process.env.PAPERCLIP_AUTH_OIDC_ISSUER = rotated.issuer;
      Object.assign(rotated.state, { sub: "person-subject", email: "person@example.test", emailVerified: true });
      const b = app();
      // B is refused at startup, before any account exists: it never serves the provider ID.
      expect((await request(b).get("/api/auth/oidc/provider")).body).toEqual({ provider: null, unavailable: true });
      const bSignIn = await request(b).post("/api/auth/sign-in/social").set("origin", ORIGIN)
        .send({ provider: "oidc", callbackURL: "/", disableRedirect: true });
      expect(bSignIn.body.url).toBeUndefined();

      // A then commits an account for subject S, and a flow for S is replayed against B's handler.
      const aFlow = await start(a);
      const aLogin = await complete(a, aFlow);
      expect(aLogin.headers.location).toContain("/invite/test-invite");
      const [aAccount] = await db.select().from(authAccounts);
      expect(aAccount).toMatchObject({ providerId: "oidc", accountId: "person-subject", issuer: provider.issuer });
      const replay = await complete(b, await start(a));
      expect(cookies(replay)).not.toContain("session_token=");
      const sessions = await db.select().from(authSessions);
      expect(sessions).toHaveLength(1);
      expect(await oidcIssuers()).toEqual([provider.issuer]);
      expect(await boundOidcIssuer(db, "oidc")).toBe(provider.issuer);
    });

    it.each([["the binding row is removed", "remove"], ["the binding row names another issuer", "replace"]])(
      "refuses sign-in and account creation on a running instance when %s",
      async (_name, change) => {
        const api = app();
        const flow = await start(api);
        const id = oidcIssuerBindingId("oidc");
        if (change === "remove") await db.delete(authVerifications).where(eq(authVerifications.id, id));
        else await db.update(authVerifications).set({ value: rotated.issuer }).where(eq(authVerifications.id, id));

        const response = await complete(api, flow);
        expect(response.headers.location).toContain("error=oidc_issuer_binding_mismatch");
        expect(await db.select().from(authSessions)).toHaveLength(0);
        expect(await oidcIssuers()).toEqual([]);
      },
    );

    it("refuses sign-in on a running instance once an account of its provider ID records another issuer", async () => {
      process.env.PAPERCLIP_AUTH_OIDC_ISSUER = rotated.issuer;
      Object.assign(rotated.state, { sub: "person-subject", email: "person@example.test", emailVerified: true });
      const api = app();
      expect((await request(api).get("/api/auth/oidc/provider")).body)
        .toEqual({ provider: { providerId: "oidc", displayName: "OpenID Connect" } });
      const flow = await start(api);

      // An account recording issuer A appears for the same subject (e.g. restored from a backup).
      const now = new Date();
      await db.insert(authUsers).values({ id: "issuer-a-user", name: "A", email: "a@example.test", emailVerified: true, createdAt: now, updatedAt: now });
      await db.insert(authAccounts).values({ id: "issuer-a-account", userId: "issuer-a-user", providerId: "oidc",
        accountId: "person-subject", issuer: provider.issuer, createdAt: now, updatedAt: now });

      const response = await complete(api, flow);
      expect(response.headers.location).toContain("error=oidc_issuer_binding_mismatch");
      expect(await db.select().from(authSessions)).toHaveLength(0);
      expect(await oidcIssuers()).toEqual([provider.issuer]);
    });

    it.each([["with a null-issuer account", true], ["with no account", false]])(
      "lets only one of two concurrent initializers with different issuers bind the provider ID %s",
      async (_name, withAccount) => {
        if (withAccount) {
          const now = new Date();
          await db.insert(authUsers).values({ id: "racing-user", name: "Racing", email: "racing@example.test", emailVerified: true, createdAt: now, updatedAt: now });
          await db.insert(authAccounts).values({ id: "racing-account", userId: "racing-user", providerId: "oidc",
            accountId: "person-subject", issuer: null, createdAt: now, updatedAt: now });
        }

        // A checks (nothing bound) and pauses before writing; B then runs its check.
        let release!: () => void;
        const paused = new Promise<void>((resolve) => { release = resolve; });
        let checked!: () => void;
        const aChecked = new Promise<void>((resolve) => { checked = resolve; });
        const a = assertOidcIssuerBinding(db, { providerId: "oidc", issuer: provider.issuer },
          { afterCheck: async () => { checked(); await paused; } });
        await aChecked;
        const b = assertOidcIssuerBinding(db, { providerId: "oidc", issuer: rotated.issuer });
        const bOutcome = b.then(() => "bound", () => "refused");
        // B must not get past A's check: wait until it is blocked on A's lock (or, if unserialized, has finished).
        for (let i = 0; i < 200; i++) {
          const [{ waiting }] = await db.execute<{ waiting: number }>(sql`select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted`);
          if (waiting > 0 || await Promise.race([bOutcome, Promise.resolve("pending")]) !== "pending") break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        release();

        await expect(a).resolves.toBeUndefined();
        await expect(b).rejects.toThrow(`OIDC provider ID "oidc" is bound to issuer ${provider.issuer}, but PAPERCLIP_AUTH_OIDC_ISSUER is ${rotated.issuer}`);
        expect(await boundOidcIssuer(db, "oidc")).toBe(provider.issuer);
        expect(await oidcIssuers()).toEqual(withAccount ? [provider.issuer] : []);
        // B stays refused after A has committed.
        await expect(assertOidcIssuerBinding(db, { providerId: "oidc", issuer: rotated.issuer })).rejects.toThrow("is bound to issuer");
      },
    );
  });

  it("bounds a stalled discovery request and keeps password recovery usable", async () => {
    provider.state.stallDiscovery = true;
    const api = app();
    const startTime = Date.now();
    expect((await request(api).get("/api/auth/oidc/provider")).body).toEqual({ provider: null, unavailable: true });
    expect(Date.now() - startTime).toBeLessThan(8000);
    expect((await passwordSignup(api)).status).toBe(200);
  });

  it("leaves password authentication unchanged when OIDC is not configured", async () => {
    for (const key of Object.keys(process.env)) if (key.startsWith("PAPERCLIP_AUTH_OIDC_")) delete process.env[key];
    const api = app();
    expect((await request(api).get("/api/auth/oidc/provider")).body).toEqual({ provider: null });
    expect((await passwordSignup(api)).status).toBe(200);
  });
  describe("with password sign-in disabled", () => {
    const oidcOnly = () => app(false, true);
    // A password account and session created before the flag was turned on.
    async function legacyPasswordUser() {
      const local = await passwordSignup(app());
      expect(local.status).toBe(200);
      return cookies(local);
    }

    it("refuses every password endpoint without verifying the stored hash", async () => {
      const session = await legacyPasswordUser();
      const api = oidcOnly();
      const context = await (api.locals.auth as Auth).$context;
      const verify = vi.spyOn(context.password, "verify");
      const hash = vi.spyOn(context.password, "hash");
      try {
        const post = (path: string, body: object) =>
          request(api).post(`/api/auth/${path}`).set("origin", ORIGIN).set("cookie", session).send(body);
        for (const [path, body] of [
          ["sign-in/email", { email: "person@example.test", password: PASSWORD }],
          ["set-password", { newPassword: "new-password-123" }],
          ["sign-in/email/", { email: "person@example.test", password: PASSWORD }],
          ["sign-up/email", { name: "Another", email: "another@example.test", password: PASSWORD }],
          ["request-password-reset", { email: "person@example.test", redirectTo: "/" }],
          ["forget-password", { email: "person@example.test", redirectTo: "/" }],
          ["reset-password", { newPassword: "new-password-123", token: "forged" }],
          ["change-password", { currentPassword: PASSWORD, newPassword: "new-password-123" }],
          ["verify-password", { password: PASSWORD }],
          ["link-social", { provider: "oidc", callbackURL: "/", additionalData: { password: PASSWORD } }],
          ["unlink-account", { providerId: "credential" }],
        ] as const) {
          const response = await post(path, body);
          // Server-only or legacy paths Better Auth 1.7 does not route may 404; never 2xx.
          const allowed = ["set-password", "forget-password"].includes(path) || path.endsWith("/") ? [403, 404] : [403];
          expect(allowed, `${path}: ${response.status} ${JSON.stringify(response.body)}`).toContain(response.status);
          expect(cookies(response), path).not.toContain("session_token");
        }
        expect((await request(api).get("/api/auth/reset-password/forged-token?callbackURL=/")).status).toBe(403);
        expect(verify).not.toHaveBeenCalled();
        expect(hash).not.toHaveBeenCalled();
      } finally { verify.mockRestore(); hash.mockRestore(); }
      expect(await db.select().from(authUsers)).toHaveLength(1);
      expect(await oauthStates()).toHaveLength(0);
    });

    it("signs in with OIDC, including an account linked while passwords were enabled", async () => {
      const session = await legacyPasswordUser();
      const linking = app();
      expect((await complete(linking, await start(linking, session, PASSWORD))).headers.location).toContain("/invite/test-invite");
      const api = oidcOnly();
      expect((await request(api).get("/api/auth/oidc/provider")).body).toEqual({ provider: { providerId: "oidc", displayName: "OpenID Connect" } });
      const login = await complete(api, await start(api));
      expect(login.headers.location).toContain("/invite/test-invite");
      const actor = await request(api).get("/actor").set("cookie", cookies(login));
      expect(actor.body).toMatchObject({ type: "board", source: "session" });
      expect(await db.select().from(authUsers)).toHaveLength(1);
      // The stored hash is kept, but inert.
      expect((await db.select().from(authAccounts)).map((account) => account.providerId).sort()).toEqual(["credential", "oidc"]);
      expect((await request(api).post("/api/auth/sign-in/email").set("origin", ORIGIN)
        .send({ email: "person@example.test", password: PASSWORD })).status).toBe(403);
    });

    it("allows only the configured provider on social sign-in", async () => {
      const response = await request(oidcOnly()).post("/api/auth/sign-in/social").set("origin", ORIGIN)
        .send({ provider: "github", callbackURL: "/", disableRedirect: true });
      expect(response.status).toBe(403);
    });

    it("refuses to build without OIDC configuration", () => {
      for (const key of Object.keys(process.env)) if (key.startsWith("PAPERCLIP_AUTH_OIDC_")) delete process.env[key];
      expect(() => oidcOnly()).toThrow("PAPERCLIP_AUTH_DISABLE_PASSWORD_LOGIN=true requires OIDC sign-in");
    });

    it("starts without the provider during an outage and enables sign-in once discovery recovers", async () => {
      provider.state.outage = true;
      const api = app(false, true, { initialDelayMs: 20, maxDelayMs: 100 });
      const auth = api.locals.auth as ReturnType<typeof createBetterAuthInstance>;
      await expect(auth.ready()).resolves.toBeUndefined();
      expect(oidcProviderReady()).toBe(false);
      const workErrors: unknown[] = [];
      const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: (err) => { workErrors.push(err); } });
      const work = registerOidcDiscoveryWork(coordinator, auth.oidcDiscoveryRetry!);
      onTestFinished(() => coordinator.stop());
      await work.ready;
      // Everything outside browser sign-in keeps answering.
      expect((await request(api).get("/actor")).status).toBe(200);
      expect((await request(api).get("/api/auth/oidc/provider")).body).toEqual({ provider: null, unavailable: true });
      const refused = await request(api).post("/api/auth/sign-in/social").set("origin", ORIGIN)
        .send({ provider: "oidc", callbackURL: "/invite/test-invite", disableRedirect: true });
      expect(refused.status).toBe(503);
      expect(refused.body.message).toBe("The sign-in provider is unavailable. Try again in a moment.");
      // The durable issuer binding is not an OAuth sign-in attempt.
      expect(await oauthStates()).toHaveLength(0);
      // Password sign-in stays off while the provider is down.
      expect((await request(api).post("/api/auth/sign-in/email").set("origin", ORIGIN)
        .send({ email: "person@example.test", password: PASSWORD })).status).toBe(403);

      const failedAttempts = provider.state.discoveryRequests;
      await vi.waitFor(() => expect(provider.state.discoveryRequests).toBeGreaterThan(failedAttempts + 1), { timeout: 5000 });
      provider.state.outage = false;
      await vi.waitFor(() => expect(oidcProviderReady()).toBe(true), { timeout: 5000 });
      expect((await request(api).get("/api/auth/oidc/provider")).body)
        .toEqual({ provider: { providerId: "oidc", displayName: "OpenID Connect" } });
      const login = await complete(api, await start(api));
      expect(login.headers.location).toContain("/invite/test-invite");
      expect((await request(api).get("/actor").set("cookie", cookies(login))).body).toMatchObject({ type: "board", source: "session" });
      // Recovered: no further discovery traffic and no retry deadline.
      const settled = provider.state.discoveryRequests;
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(provider.state.discoveryRequests).toBe(settled);
      expect(auth.oidcDiscoveryRetry!.nextRetryAt()).toBeNull();
      expect(coordinator.nextWakeAt()).toBeNull();
      expect(workErrors).toEqual([]);
    });

    it("pauses discovery retries during drain and stops them on shutdown during an outage", async () => {
      provider.state.outage = true;
      const api = app(false, true, { initialDelayMs: 20, maxDelayMs: 100 });
      const auth = api.locals.auth as ReturnType<typeof createBetterAuthInstance>;
      await auth.ready();
      let canRun = false;
      const workErrors: unknown[] = [];
      const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => canRun, onError: (err) => { workErrors.push(err); } });
      onTestFinished(() => coordinator.stop());
      const work = registerOidcDiscoveryWork(coordinator, auth.oidcDiscoveryRetry!);
      await work.ready;

      // Drain: the deadline stays registered but no discovery request is made.
      const drained = provider.state.discoveryRequests;
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(provider.state.discoveryRequests).toBe(drained);
      expect(coordinator.nextWakeAt()).not.toBeNull();

      canRun = true;
      await vi.waitFor(() => expect(provider.state.discoveryRequests).toBeGreaterThan(drained + 1), { timeout: 5000 });

      await work.stop();
      expect(auth.oidcDiscoveryRetry!.nextRetryAt()).toBeNull();
      expect(coordinator.nextWakeAt()).toBeNull();
      const stopped = provider.state.discoveryRequests;
      provider.state.outage = false;
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(provider.state.discoveryRequests).toBe(stopped);
      expect(oidcProviderReady()).toBe(false);
      expect((await request(api).post("/api/auth/sign-in/social").set("origin", ORIGIN)
        .send({ provider: "oidc", callbackURL: "/invite/test-invite", disableRedirect: true })).status).toBe(503);
      expect(workErrors).toEqual([]);
    });

    const oidcOnlyAuth = () => createBetterAuthInstance(db, { deploymentMode: "authenticated", deploymentExposure: "private",
      authBaseUrlMode: "explicit", authPublicBaseUrl: ORIGIN, authDisableSignUp: false, authDisablePasswordLogin: true,
      allowedHostnames: ["127.0.0.1"], port: 41999 } as Config, [ORIGIN]);

    it("refuses to start on an invalid discovery document instead of retrying it", async () => {
      provider.state.discoveryIssuer = "https://other-issuer.example.test";
      provider.state.discoveryRequests = 0;
      const startedAt = Date.now();
      await expect(oidcOnlyAuth().ready()).rejects.toThrow("Cause: OIDC discovery issuer does not match configuration.");
      expect(Date.now() - startedAt).toBeLessThan(900);
      expect(provider.state.discoveryRequests).toBe(1);
    });

    it("leaves password sign-in unchanged when the flag is off", async () => {
      await legacyPasswordUser();
      const config = { deploymentMode: "authenticated", deploymentExposure: "private", authBaseUrlMode: "explicit",
        authPublicBaseUrl: ORIGIN, authDisableSignUp: false, authDisablePasswordLogin: false,
        allowedHostnames: ["127.0.0.1"], port: 41999 } as Config;
      const auth = createBetterAuthInstance(db, config, [ORIGIN]);
      await auth.ready();
      const api = express();
      api.all("/api/auth/{*authPath}", createBetterAuthHandler(auth));
      expect((await request(api).post("/api/auth/sign-in/email").set("origin", ORIGIN)
        .send({ email: "person@example.test", password: PASSWORD })).status).toBe(200);
    });
  });
});

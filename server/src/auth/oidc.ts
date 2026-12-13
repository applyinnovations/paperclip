import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { APIError, addOAuthServerContext, createAuthEndpoint, createAuthMiddleware, getOAuthState, getSessionFromCtx } from "better-auth/api";
import { genericOAuth } from "better-auth/plugins";
import { createRemoteJWKSet, decodeJwt } from "jose";
import { oidcUrl, type OidcConfig } from "./oidc-config.js";
import { setOidcProviderReady } from "./oidc-status.js";
import { logger } from "../middleware/logger.js";
import { describeErrorCause, isTransientNetworkError } from "../startup-dependency-wait.js";
import { OidcIssuerBindingError } from "./oidc-issuer-binding.js";

const PROVIDER_CREDENTIAL_PATHS = new Set(["/get-access-token", "/refresh-token", "/account-info"]);

const SIGNING_ALGORITHMS = new Set(["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"]);

/**
 * Discovery failed in a way a restart or reschedule of the provider can fix:
 * no connection, a timeout, or an HTTP 408, 429 or 5xx. The server starts
 * without the provider and retries these in the background; any other discovery
 * error is a configuration problem and, when password sign-in is disabled,
 * stops startup at once.
 */
export class OidcDiscoveryUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "OidcDiscoveryUnavailableError";
  }
}

/** Discovery request timeout. */
const DISCOVERY_TIMEOUT_MS = 5000;

export async function discoverOidc(config: OidcConfig, signal?: AbortSignal) {
  const url = `${config.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
  let response: Response;
  try {
    const timeout = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
    response = await fetch(url, { signal: signal ? AbortSignal.any([timeout, signal]) : timeout, redirect: "error" });
  } catch (error) {
    const message = `OIDC discovery request to ${url} failed: ${describeErrorCause(error)}`;
    if (isTransientNetworkError(error)) throw new OidcDiscoveryUnavailableError(message, { cause: error });
    throw new Error(message, { cause: error });
  }
  if (!response.ok) {
    const message = `OIDC discovery at ${url} returned HTTP ${response.status}.`;
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      throw new OidcDiscoveryUnavailableError(message);
    }
    throw new Error(message);
  }
  let metadata: Record<string, unknown>;
  try {
    metadata = await response.json() as Record<string, unknown>;
  } catch (error) {
    if (isTransientNetworkError(error)) {
      throw new OidcDiscoveryUnavailableError(`OIDC discovery at ${url} failed: ${describeErrorCause(error)}`, { cause: error });
    }
    throw new Error(`OIDC discovery at ${url} is not valid JSON.`, { cause: error });
  }
  if (metadata.issuer !== config.issuer) throw new Error("OIDC discovery issuer does not match configuration.");
  const allowLoopback = new URL(config.issuer).protocol === "http:";
  const endpoint = (name: string) => {
    if (typeof metadata[name] !== "string") throw new Error("OIDC discovery is incomplete.");
    return oidcUrl(metadata[name], allowLoopback, true).href;
  };
  const algorithms = Array.isArray(metadata.id_token_signing_alg_values_supported)
    ? metadata.id_token_signing_alg_values_supported.filter((alg): alg is string => typeof alg === "string" && SIGNING_ALGORITHMS.has(alg))
    : [];
  if (!algorithms.length) throw new Error("OIDC discovery has no supported signing algorithm.");
  for (const [field, required] of [
    ["response_types_supported", "code"],
    ["code_challenge_methods_supported", "S256"],
    ["token_endpoint_auth_methods_supported", config.tokenEndpointAuth],
  ] as const) {
    if (Array.isArray(metadata[field]) && !metadata[field].includes(required)) {
      throw new Error("OIDC discovery does not support the required authorization code flow.");
    }
  }
  return {
    authorizationUrl: endpoint("authorization_endpoint"),
    tokenUrl: endpoint("token_endpoint"),
    jwksUrl: endpoint("jwks_uri"),
    algorithms,
  };
}

export type OidcDiscovery = Awaited<ReturnType<typeof discoverOidc>>;

export type OidcRetryOptions = {
  /** Delay before the first background retry. */
  initialDelayMs?: number;
  /** Upper bound of the doubling back-off between retries. */
  maxDelayMs?: number;
};

const DEFAULT_RETRY: Required<OidcRetryOptions> = { initialDelayMs: 1_000, maxDelayMs: 30_000 };

export const OIDC_UNAVAILABLE_MESSAGE = "The sign-in provider is unavailable. Try again in a moment.";

/**
 * The retry obligation left by a failed discovery. It owns no timer: the
 * server's shared work coordinator runs it at `nextRetryAt()`
 * (`registerOidcDiscoveryWork`), and stopping that worker disposes it.
 */
export type OidcDiscoveryRetry = {
  readonly maxDelayMs: number;
  /** When the next discovery attempt is due; `null` once nothing waits on discovery. */
  nextRetryAt(): number | null;
  /** Retries discovery when due and registers the provider on success. Never rejects. */
  retryIfDue(signal: AbortSignal): Promise<void>;
  /** Notified when an auth context starts waiting on discovery. */
  onScheduled(listener: () => void): () => void;
  /** Stops all further discovery and releases the auth contexts waiting on it. */
  dispose(): void;
};

type AuthInitContext = Parameters<NonNullable<BetterAuthPlugin["init"]>>[0];

function hasProvider(ctx: Pick<AuthInitContext, "socialProviders">, providerId: string): boolean {
  return ctx.socialProviders.some((entry) => entry.id === providerId);
}

/**
 * An unreachable provider never stops startup: the provider is unavailable
 * (browser sign-in answers 503) and `discoveryRetry` holds a doubling, capped
 * retry deadline until discovery succeeds and the provider is registered on the
 * live auth context. Agent and API-key traffic never depends on it.
 * `required` is set when password sign-in is disabled; it refuses linking,
 * which needs a password, and a configuration error (anything but
 * `OidcDiscoveryUnavailableError`) then rejects Better Auth's context so startup
 * fails at once with the cause instead of running with no sign-in method.
 */
export function oidcSignIn(
  config: OidcConfig | null,
  opts: {
    required?: boolean;
    retry?: OidcRetryOptions;
    assertIssuerBinding?: (config: OidcConfig) => Promise<void>;
  } = {},
): { plugin: BetterAuthPlugin; discoveryRetry: OidcDiscoveryRetry | null } {
  const retry = { ...DEFAULT_RETRY, ...opts.retry };
  setOidcProviderReady(config ? { providerId: config.providerId, ready: false } : null);
  let discovery: OidcDiscovery | null = null;
  let inflight: Promise<OidcDiscovery> | null = null;
  // Better Auth contexts (an instance may have two) still waiting for the provider.
  const pending = new Set<AuthInitContext>();
  const listeners = new Set<() => void>();
  let nextAt: number | null = null;
  let delayMs = retry.initialDelayMs;
  let failures = 0;
  let disposed = false;

  const discover = () => inflight ??= discoverOidc(config!)
    .then((result) => { discovery = result; return result; })
    .finally(() => { inflight = null; });

  async function buildProvider(ctx: AuthInitContext, found: OidcDiscovery) {
    const cfg = config!;
    const plugin = genericOAuth({ config: [{
      providerId: cfg.providerId,
      name: cfg.displayName,
      clientId: cfg.clientId,
      clientSecret: cfg.clientSecret,
      tokenEndpointAuth: { method: cfg.tokenEndpointAuth },
      authorizationUrl: found.authorizationUrl,
      tokenUrl: found.tokenUrl,
      accountSubject: ({ profile }) => typeof profile.sub === "string" ? profile.sub : "",
      redirectURI: `${cfg.baseUrl}/api/auth/callback/${cfg.providerId}`,
      scopes: ["openid", "profile", "email"],
      pkce: true,
      disableSignUp: cfg.disableSignUp,
      disableProviderLogout: true,
      getUserInfo: async (tokens) => {
        if (!tokens.idToken) return null;
        const claims = decodeJwt(tokens.idToken);
        if (
          typeof claims.sub !== "string" || !claims.sub ||
          typeof claims.email !== "string" || !claims.email || claims.email_verified !== true ||
          typeof claims.exp !== "number" || typeof claims.iat !== "number" ||
          (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== cfg.clientId) ||
          (claims.azp !== undefined && claims.azp !== cfg.clientId)
        ) return null;
        return { ...claims, sub: claims.sub, email: claims.email, emailVerified: true,
          name: typeof claims.name === "string" && claims.name ? claims.name : claims.email };
      },
    }] });
    const result = await plugin.init(ctx);
    const provider = result.context.socialProviders.find((entry) => entry.id === cfg.providerId);
    if (!provider) throw new Error("OIDC provider registration failed.");
    provider.issuer = cfg.issuer;
    provider.idToken = {
      issuer: cfg.issuer,
      audience: cfg.clientId,
      algorithms: found.algorithms,
      jwks: createRemoteJWKSet(new URL(found.jwksUrl), { timeoutDuration: 5000 }),
    };
    provider.requiresIdTokenNonce = true;
    provider.options = { ...provider.options, disableIdTokenSignIn: false };
    return { result, provider };
  }

  function markReady() {
    if (pending.size) return;
    nextAt = null;
    setOidcProviderReady({ providerId: config!.providerId, ready: true });
    delayMs = retry.initialDelayMs;
    if (failures) logger.info({ issuer: config!.issuer, failedAttempts: failures }, "OIDC provider discovered; browser sign-in is available again");
    failures = 0;
  }

  /** Records a failure and the next deadline; returns the wait before it. */
  function recordFailure(): number {
    failures++;
    const waitMs = delayMs;
    delayMs = Math.min(delayMs * 2, retry.maxDelayMs);
    nextAt = Date.now() + waitMs;
    return waitMs;
  }

  const discoveryRetry: OidcDiscoveryRetry = {
    maxDelayMs: retry.maxDelayMs,
    nextRetryAt: () => disposed || !pending.size ? null : nextAt,
    async retryIfDue(signal) {
      if (disposed || signal.aborted || !pending.size || nextAt === null || Date.now() < nextAt) return;
      nextAt = null;
      try {
        const found = await discoverOidc(config!, signal);
        discovery = found;
        for (const ctx of [...pending]) {
          if (disposed || signal.aborted) return;
          if (!hasProvider(ctx, config!.providerId)) {
            // Late registration: request handlers read `socialProviders` from this live context.
            const { provider } = await buildProvider(ctx, found);
            ctx.socialProviders.unshift(provider);
          }
          pending.delete(ctx);
        }
        markReady();
      } catch (err) {
        if (disposed || signal.aborted) return;
        const nextRetryMs = recordFailure();
        logger.warn({ err, cause: describeErrorCause(err), issuer: config!.issuer, failedAttempts: failures, nextRetryMs },
          "OIDC provider discovery still failing; browser sign-in stays unavailable");
      }
    },
    onScheduled(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose() {
      disposed = true;
      pending.clear();
      listeners.clear();
      nextAt = null;
    },
  };

  const plugin: BetterAuthPlugin = {
    id: "paperclip-oidc",
    // Match Better Auth's credential-attempt policy before the linking hook verifies a password.
    rateLimit: config ? [{ pathMatcher: (path: string) => path === "/link-social", window: 10, max: 3 }] : [],
    endpoints: {
      oidcProvider: createAuthEndpoint("/oidc/provider", { method: "GET" }, async (ctx) => {
        ctx.setHeader("Cache-Control", "no-store");
        if (!config) return ctx.json({ provider: null });
        if (!hasProvider(ctx.context, config.providerId)) return ctx.json({ provider: null, unavailable: true });
        return ctx.json({ provider: { providerId: config.providerId, displayName: config.displayName } });
      }),
    },
    init: async (ctx) => {
      if (!config) return {};
      try {
        await opts.assertIssuerBinding?.(config);
        const { result } = await buildProvider(ctx, discovery ?? await discover());
        markReady();
        return result;
      } catch (err) {
        setOidcProviderReady({ providerId: config.providerId, ready: false });
        if (err instanceof OidcIssuerBindingError) {
          if (opts.required) throw new Error(`${err.message} Password sign-in is disabled, so Paperclip will not start.`);
          // Better Auth's logger is redacted (oidcAccountOptions); the operator needs this message.
          logger.error({ component: "oidc", providerId: config.providerId }, `${err.message} Local authentication remains available.`);
          return {};
        }
        const cause = describeErrorCause(err);
        if (opts.required && !(err instanceof OidcDiscoveryUnavailableError)) {
          // A configuration error will not fix itself; fail closed instead of starting with no sign-in method.
          throw new Error(
            "OIDC provider initialization failed and password sign-in is disabled (PAPERCLIP_AUTH_DISABLE_PASSWORD_LOGIN=true). " +
            `Refusing to start without a sign-in method. Cause: ${cause}. ` +
            "Check the issuer, discovery document and network access, then restart.",
            { cause: err },
          );
        }
        if (disposed) return {};
        pending.add(ctx);
        // Another context's failure may already have set the deadline.
        const nextRetryMs = nextAt === null ? recordFailure() : Math.max(0, nextAt - Date.now());
        // The retry worker reads its own deadline after each attempt; only a new obligation wakes it.
        for (const listener of [...listeners]) listener();
        logger.warn({ err, cause, issuer: config.issuer, failedAttempts: failures, nextRetryMs },
          "OIDC provider initialization failed; starting without it and retrying discovery in the background. Browser sign-in is unavailable until it succeeds; API and agent authentication are unaffected.");
        return {};
      }
    },
    hooks: {
      before: [{
        // Paperclip uses its sole social provider for identity, never provider API access.
        // Canonical endpoint paths also cover legacy account rows and account-cookie selectors.
        matcher: (ctx) => Boolean(config && ctx.path && PROVIDER_CREDENTIAL_PATHS.has(ctx.path)),
        handler: createAuthMiddleware(async () => {
          throw new APIError("FORBIDDEN", { message: "Provider credentials are unavailable for this sign-in integration." });
        }),
      }, {
        matcher: (ctx) => Boolean(config && (ctx.path === "/sign-in/social" || ctx.path === "/link-social") && ctx.body?.provider === config.providerId),
        handler: createAuthMiddleware(async (ctx) => {
          if (ctx.headers?.get("origin") !== config!.baseUrl) {
            throw new APIError("FORBIDDEN", { message: "OIDC requests require this instance's public origin." });
          }
          if (ctx.body?.scopes !== undefined || ctx.body?.additionalParams !== undefined) {
            throw new APIError("BAD_REQUEST", { message: "OIDC sign-in uses fixed identity permissions." });
          }
          if (ctx.body?.idToken) throw new APIError("BAD_REQUEST", { message: "Use the OIDC authorization code flow." });
          for (const field of ["callbackURL", "errorCallbackURL", "newUserCallbackURL"]) {
            const value: unknown = ctx.body?.[field];
            if (value !== undefined && (typeof value !== "string" || new URL(value, config!.baseUrl).origin !== config!.baseUrl)) {
              throw new APIError("BAD_REQUEST", { message: "OIDC return URLs must use this instance's public origin." });
            }
          }
          if (!hasProvider(ctx.context, config!.providerId)) {
            throw new APIError("SERVICE_UNAVAILABLE", { message: OIDC_UNAVAILABLE_MESSAGE });
          }
          if (ctx.path !== "/link-social") return;
          // Linking confirms a local password; refuse it outright when passwords are disabled.
          if (opts.required) throw new APIError("FORBIDDEN", { message: "Password sign-in is disabled on this instance. Use single sign-on." });
          const session = await getSessionFromCtx(ctx, { disableCookieCache: true });
          if (!session) throw new APIError("UNAUTHORIZED", { message: "Sign in before linking an account." });
          const password: unknown = ctx.body?.additionalData?.password;
          const accounts = await ctx.context.internalAdapter.findAccounts(session.user.id);
          const credential = accounts.find((account) => account.providerId === "credential" && account.password);
          if (typeof password !== "string" || !credential?.password || !await ctx.context.password.verify({ password, hash: credential.password })) {
            throw new APIError("UNAUTHORIZED", { message: "Confirm your current Paperclip password to link an account." });
          }
          ctx.body.additionalData = {};
          await addOAuthServerContext({ paperclipOidcLink: { sessionId: session.session.id, userId: session.user.id, confirmedAt: Date.now() } });
        }),
      }],
    },
  };
  return { plugin, discoveryRetry: config ? discoveryRetry : null };
}

export function oidcAccountOptions(config: OidcConfig | null): Pick<BetterAuthOptions, "account" | "user" | "logger"> {
  if (!config) return {};
  return {
    logger: { level: "warn", log: (level) => {
      logger[level]({ component: "better-auth" }, "Authentication event. Check provider availability and configuration; request details omitted.");
    } },
    account: { accountLinking: { enabled: true, disableImplicitLinking: true, allowDifferentEmails: false } },
    user: {
      validateUserInfo: async ({ user, source }, ctx) => {
        if (source.oauth?.providerId !== config.providerId) return;
        if (user.emailVerified !== true) return { error: "email_not_verified" };
        if (source.action !== "link-account") return;
        const state = await getOAuthState();
        const intent = state?.serverContext?.paperclipOidcLink as { sessionId?: string; userId?: string; confirmedAt?: number } | undefined;
        const session = await getSessionFromCtx(ctx, { disableCookieCache: true });
        if (!intent || !session || intent.userId !== session.user.id || intent.sessionId !== session.session.id ||
          intent.userId !== user.id || typeof intent.confirmedAt !== "number" || Date.now() - intent.confirmedAt > 5 * 60_000) {
          return { error: "link_reauthentication_required" };
        }
      },
    },
  };
}

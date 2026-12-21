import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { authAccounts, authVerifications, type Db } from "@paperclipai/db";
import type { OidcConfig } from "./oidc-config.js";

/**
 * Raised when the configured issuer does not match the issuer a provider ID is
 * bound to. Its message is written for the operator and is safe to log: it
 * names the provider ID and both issuer URLs, never a credential.
 */
export class OidcIssuerBindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OidcIssuerBindingError";
  }
}

function mismatch(providerId: string, bound: string, configured: string): OidcIssuerBindingError {
  return new OidcIssuerBindingError(
    `OIDC provider ID "${providerId}" is bound to issuer ${bound}, but PAPERCLIP_AUTH_OIDC_ISSUER is ${configured}. ` +
    "Accounts are keyed by provider ID and subject, so the new issuer's users could sign in as existing users. " +
    "Refusing to enable OIDC. To move to a new issuer, set a new PAPERCLIP_AUTH_OIDC_PROVIDER_ID and have users link it; " +
    `to keep the existing accounts, set PAPERCLIP_AUTH_OIDC_ISSUER back to ${bound}.`,
  );
}

/** Issuer values written for accounts that have no real issuer. */
const isPlaceholderIssuer = (issuer: string) => issuer.startsWith("local:");

/**
 * The issuer to record on a new account: the configured OIDC issuer for an
 * account of the configured provider ID, otherwise null. The binding check
 * reads it back from `account.issuer`.
 */
export function oidcAccountIssuer(config: Pick<OidcConfig, "providerId" | "issuer"> | null, account: { providerId: string }): string | null {
  return config && account.providerId === config.providerId ? config.issuer : null;
}

/**
 * The issuer, other than `config.issuer`, that an `account` row of
 * `config.providerId` records, or null when there is none. Placeholder
 * (`local:`) issuers are ignored.
 */
export async function foreignOidcIssuer(db: Pick<Db, "selectDistinct">, config: Pick<OidcConfig, "providerId" | "issuer">): Promise<string | null> {
  const recorded = await db.selectDistinct({ issuer: authAccounts.issuer }).from(authAccounts)
    .where(and(eq(authAccounts.providerId, config.providerId), isNotNull(authAccounts.issuer)));
  return recorded.map((row) => row.issuer!).find((value) => !isPlaceholderIssuer(value) && value !== config.issuer) ?? null;
}

/**
 * The durable binding of a provider ID to its issuer is one row of Better
 * Auth's `verification` table, keyed by this ID (the primary key, so at most
 * one issuer per provider ID), with the issuer as its value. It never expires
 * and nothing else writes this identifier. It needs no new table, and unlike
 * `account.issuer` it exists before the provider ID has any account.
 */
export const oidcIssuerBindingId = (providerId: string) => `paperclip:oidc-issuer-binding:${providerId}`;
const NEVER_EXPIRES = new Date("9999-12-31T00:00:00.000Z");

/** The issuer `providerId` is durably bound to, or null when it is unbound. */
export async function boundOidcIssuer(db: Pick<Db, "select">, providerId: string): Promise<string | null> {
  const [row] = await db.select({ value: authVerifications.value }).from(authVerifications)
    .where(eq(authVerifications.id, oidcIssuerBindingId(providerId)));
  return row?.value ?? null;
}

/**
 * Whether `config.providerId` is durably bound to `config.issuer` and no
 * account of it records another issuer. Sign-in, sign-up, linking and account
 * creation for the provider ID require this; an unbound provider ID fails
 * closed, because only startup (`assertOidcIssuerBinding`) may bind it.
 */
export async function isOidcIssuerBound(db: Pick<Db, "select" | "selectDistinct">, config: Pick<OidcConfig, "providerId" | "issuer">): Promise<boolean> {
  return await boundOidcIssuer(db, config.providerId) === config.issuer && !await foreignOidcIssuer(db, config);
}

/**
 * Binds `config.providerId` to `config.issuer`, or throws
 * `OidcIssuerBindingError` when it is bound to another issuer. Runs before
 * OIDC is enabled.
 *
 * The provider ID is bound to the issuer recorded by its durable binding row
 * (`oidcIssuerBindingId`) or, when it has none yet, by its accounts: accounts
 * written before migration 0465 (when the issuer was part of the key) and
 * accounts created since this check (see `oidcAccountIssuer`). The first
 * instance to pass writes the binding row, before any callback can run, so an
 * instance configured with another issuer refuses OIDC even when the provider
 * ID has no accounts yet: two issuers can never both serve one provider ID.
 * Accounts written between 0465 and this check have no issuer; once the check
 * passes they are recorded under the configured issuer too.
 *
 * Instances sharing a database can start concurrently with different
 * issuers. The check and the binding run in one transaction under a
 * per-provider-ID advisory lock, so they are serialized: an instance that
 * waits for the lock reads the binding the winner committed and refuses. The
 * binding row is inserted only if absent and read back before commit.
 *
 * `afterCheck` is a test seam: it runs under the lock, between the check and
 * the binding write.
 */
export async function assertOidcIssuerBinding(
  db: Db,
  config: Pick<OidcConfig, "providerId" | "issuer">,
  opts: { afterCheck?: () => Promise<void> } = {},
): Promise<void> {
  const { providerId, issuer } = config;
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`oidc-issuer-binding:${providerId}`}, 0))`);
    const check = async () => {
      const bound = await boundOidcIssuer(tx, providerId);
      if (bound && bound !== issuer) throw mismatch(providerId, bound, issuer);
      const foreign = await foreignOidcIssuer(tx, config);
      if (foreign) throw mismatch(providerId, foreign, issuer);
    };
    await check();
    await opts.afterCheck?.();

    const now = new Date();
    const id = oidcIssuerBindingId(providerId);
    await tx.insert(authVerifications)
      .values({ id, identifier: id, value: issuer, expiresAt: NEVER_EXPIRES, createdAt: now, updatedAt: now })
      .onConflictDoNothing({ target: authVerifications.id });
    await tx.update(authAccounts).set({ issuer })
      .where(and(eq(authAccounts.providerId, providerId), isNull(authAccounts.issuer)));
    await check();
    if (await boundOidcIssuer(tx, providerId) !== issuer) throw new OidcIssuerBindingError(`OIDC provider ID "${providerId}" could not be bound to issuer ${issuer}. Refusing to enable OIDC.`);
  });
}

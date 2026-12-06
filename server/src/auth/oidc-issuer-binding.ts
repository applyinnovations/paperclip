import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { authAccounts, type Db } from "@paperclipai/db";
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
 * Throws `OidcIssuerBindingError` when an `account` row of `config.providerId`
 * records an issuer other than `config.issuer`.
 *
 * A provider ID is bound to the issuer its accounts record: accounts written
 * before migration 0465 (when the issuer was part of the key) and accounts
 * created since this check (see `oidcAccountIssuer`). Accounts written in
 * between have no issuer; once the check passes they are recorded under the
 * configured issuer, so a later issuer change is refused for them too.
 *
 * Instances sharing a database can start concurrently with different
 * issuers. The check and the binding run in one transaction under a
 * per-provider-ID advisory lock, so they are serialized: an instance that
 * waits for the lock reads the issuer the winner committed and refuses. The
 * binding is read back before the transaction commits.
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
    const before = await foreignOidcIssuer(tx, config);
    if (before) throw mismatch(providerId, before, issuer);
    await opts.afterCheck?.();

    await tx.update(authAccounts).set({ issuer })
      .where(and(eq(authAccounts.providerId, providerId), isNull(authAccounts.issuer)));

    const after = await foreignOidcIssuer(tx, config);
    if (after) throw mismatch(providerId, after, issuer);
  });
}

/**
 * Whether the configured OIDC sign-in provider is usable, for `/metrics`.
 *
 * The server starts without the provider when discovery fails and keeps
 * retrying (`oidcSignIn`, `registerOidcDiscoveryWork`), so a provider that stays down shows up here as
 * `paperclip_auth_oidc_ready 0` rather than as a crash loop.
 */
import { Gauge, type Registry } from "@prometheus-io/client";

/** `null` when OIDC is not configured; otherwise the provider and whether it is registered. */
let state: { providerId: string; ready: boolean } | null = null;

export function setOidcProviderReady(value: { providerId: string; ready: boolean } | null): void {
  state = value;
}

/** `null` when OIDC is not configured. */
export function oidcProviderReady(): boolean | null {
  return state ? state.ready : null;
}

/** Registers `paperclip_auth_oidc_ready` on the process metrics registry. */
export function registerAuthOidcMetrics(registry: Registry): void {
  new Gauge({
    name: "paperclip_auth_oidc_ready",
    help: "1 when the configured OIDC sign-in provider is discovered and registered, 0 while it is unavailable, by provider id. No series when OIDC is not configured.",
    labelNames: ["provider_id"],
    registers: [registry],
    collect() {
      this.reset();
      if (state) this.set({ provider_id: state.providerId }, state.ready ? 1 : 0);
    },
  });
}

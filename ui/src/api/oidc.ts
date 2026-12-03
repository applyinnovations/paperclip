export type OidcProvider = { providerId: string; displayName: string };

/** `unavailable` while a configured provider cannot be reached; the server keeps retrying. */
export type OidcProviderState = OidcProvider | "unavailable" | null;

export const OIDC_UNAVAILABLE_MESSAGE = "Single sign-on is temporarily unavailable. Try again in a moment.";

export const oidcApi = {
  getProvider: async (): Promise<OidcProviderState> => {
    const response = await fetch("/api/auth/oidc/provider", { credentials: "include", cache: "no-store" });
    if (!response.ok) throw new Error("Cannot check single sign-on.");
    const result = await response.json() as { provider: OidcProvider | null; unavailable?: boolean };
    return result.provider ?? (result.unavailable ? "unavailable" : null);
  },
  begin: async (providerId: string, callbackURL: string, password?: string) => {
    const target = new URL(callbackURL, window.location.origin);
    if (target.origin !== window.location.origin) throw new Error("Invalid sign-in return URL.");
    const response = await fetch(`/api/auth/${password === undefined ? "sign-in/social" : "link-social"}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: providerId,
        callbackURL: target.href,
        errorCallbackURL: new URL("/auth?error=oidc", window.location.origin).href,
        disableRedirect: true,
        ...(password === undefined ? {} : { additionalData: { password } }),
      }),
    });
    if (response.status === 503) throw new Error(OIDC_UNAVAILABLE_MESSAGE);
    const result = await response.json() as { url?: string };
    if (!response.ok || !result.url) throw new Error(password === undefined
      ? "Single sign-on failed. Try again or use your Paperclip password."
      : "Cannot link this account. Check your Paperclip password and try again.");
    const redirect = new URL(result.url);
    if (redirect.protocol !== "https:" && !(redirect.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(redirect.hostname))) {
      throw new Error("Invalid provider sign-in URL.");
    }
    window.location.assign(redirect.href);
  },
};

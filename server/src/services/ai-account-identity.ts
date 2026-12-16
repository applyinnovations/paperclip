import type { AiConnectionAccountIdentity, AiConnectionMetadata } from "@paperclipai/shared";
import type { SubscriptionReader } from "./runner-subscription-reads.js";

type Observation = Omit<AiConnectionAccountIdentity, "connectionId" | "grantId">;

/** Only Codex currently offers a documented account RPC. An email is a
 * display hint for the authorized viewer, never proof of a billing identity. */
export async function probeAiAccountIdentity(
  metadata: AiConnectionMetadata,
  reader: SubscriptionReader | null,
): Promise<Observation> {
  const empty = { checkedAt: new Date().toISOString(), accountLabel: null, organizationLabel: null };
  if (metadata.provider !== "openai" || metadata.method !== "subscription" || metadata.routing) {
    return { ...empty, status: "unavailable", errorCode: "unsupported", message: "Account details are unavailable for this sign-in method." };
  }
  try {
    if (reader?.readSubscriptionIdentity) {
      const signal = AbortSignal.timeout(6_000);
      const account = await Promise.race([
        reader.readSubscriptionIdentity(signal),
        new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true })),
      ]);
      const email = account?.email;
      if (email && email.length <= 254 && /^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/.test(email)
        && !/[\u0000-\u001f\u007f]/.test(email)) {
        return { ...empty, status: "available", accountLabel: email };
      }
    }
  } catch { /* Never expose a provider response or credentials. */ }
  return { ...empty, status: "unavailable", errorCode: "provider_unavailable",
    message: "The active Codex client did not report account details." };
}

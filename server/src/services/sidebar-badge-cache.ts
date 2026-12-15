import { createHash } from "node:crypto";
import type { SidebarBadges } from "@paperclipai/shared";
import type { AuthorizationActor } from "./authorization.js";
import { subscribeAllCompanyLiveEvents } from "./live-events.js";

type Entry =
  | { companyId: string; pending: Promise<SidebarBadges> }
  | { companyId: string; badges: SidebarBadges; expiresAt: number };

// Pending and completed reads share a single LRU budget. Removing an entry
// detaches even an unfinished read: its completion can never reinsert it.
const entries = new Map<string, Entry>();
const maxEntries = 256;
const ttlMs = 3_000;
let nextRouterId = 0;

export function createSidebarBadgeReader() {
  if (nextRouterId === 0) {
    subscribeAllCompanyLiveEvents(({ type, companyId }) => {
      if (type !== "activity.logged" && type !== "heartbeat.run.status" &&
          type !== "heartbeat.run.queued" && type !== "agent.status") return;
      for (const [key, entry] of entries) {
        if (entry.companyId === companyId) entries.delete(key);
      }
    });
  }
  const routerId = ++nextRouterId;

  return async (
    companyId: string,
    actor: AuthorizationActor,
    load: () => Promise<SidebarBadges>,
  ) => {
    // Include the entire request principal (including delegated authority,
    // key scope and membership flags) without retaining raw actor data.
    const key = createHash("sha256").update(JSON.stringify([routerId, companyId, actor])).digest("hex");
    const previous = entries.get(key);
    if (previous) {
      entries.delete(key);
      if ("pending" in previous || previous.expiresAt > Date.now()) {
        entries.set(key, previous);
        return "pending" in previous
          ? { source: "shared", badges: await previous.pending }
          : { source: "hit", badges: previous.badges };
      }
    }

    const entry: Entry = { companyId, pending: load() };
    if (entries.size >= maxEntries) entries.delete(entries.keys().next().value!);
    entries.set(key, entry);
    try {
      const badges = await entry.pending;
      if (entries.get(key) === entry) entries.set(key, { companyId, badges, expiresAt: Date.now() + ttlMs });
      return { source: "miss", badges };
    } catch (error) {
      if (entries.get(key) === entry) entries.delete(key);
      throw error;
    }
  };
}

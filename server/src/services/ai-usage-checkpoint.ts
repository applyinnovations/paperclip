import { randomUUID } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { aiProviderSchema } from "@paperclipai/shared";
import { z } from "zod";
import { ensureDurableDirectory, syncDirectory } from "../lib/durable-directory.js";
import { logger } from "../middleware/logger.js";
import { trackIdleWork } from "./task-admission.js";
import type { AiUsageStore, UsageConnection } from "./ai-usage-store.js";

// Only normalized quota data crosses the persistence boundary. No grant,
// credential, request, raw provider response or diagnostic message belongs here.
const instant = z.string().datetime({ offset: true });
const percent = z.number().finite().nonnegative();
const accountSchema = z.object({
  provider: aiProviderSchema, companySlug: z.string().max(64), accountId: z.string().max(128),
  plan: z.object({ type: z.string().max(48).nullable(), observedAt: instant, changedAt: instant.optional() }).optional(),
  lastObservedAt: instant.nullable(), lastCheckAt: instant.nullable(),
  lastCheckFailed: z.boolean(), checkFailureCount: z.number().int().nonnegative(),
  unavailableReason: z.string().max(128).nullable(),
  windows: z.array(z.object({
    windowId: z.string().min(1).max(256), windowLabel: z.string().max(512),
    admission: z.enum(["allowed", "warning", "rejected"]).nullable().optional(),
    remainingAmount: z.number().finite().nonnegative().nullable().optional(), disabled: z.boolean().optional(),
    usedPercent: percent.nullable(), resetAt: instant.nullable(),
    observedAt: instant, source: z.enum(["run", "check"]), unavailableReason: z.string().max(128).nullable(),
    samples: z.array(z.object({
      at: z.number().finite(), resetAt: z.number().finite().nullable(), usedPercent: percent,
    })).max(288),
  })).max(128),
});
export type UsageCheckpoint = z.infer<typeof accountSchema>[];
const maxBytes = 32 * 1024 * 1024;

async function readCheckpoint(path: string): Promise<UsageCheckpoint> {
  const file = await open(path, "r");
  try {
    if ((await file.stat()).size > maxBytes) throw new Error("Oversized usage checkpoint");
    const rows = z.array(z.unknown()).max(500).parse(JSON.parse(await file.readFile("utf8")));
    const valid: UsageCheckpoint = [];
    for (const row of rows) {
      const result = accountSchema.safeParse(row);
      if (result.success) valid.push(result.data);
      else logger.warn("Ignored an invalid usage checkpoint entry");
    }
    return valid;
  } finally { await file.close(); }
}

async function saveCheckpoint(directory: string, path: string, data: UsageCheckpoint) {
  const encoded = JSON.stringify(data);
  if (Buffer.byteLength(encoded) > maxBytes) throw new Error("Oversized usage checkpoint");
  await ensureDurableDirectory(directory);
  const temp = join(directory, randomUUID() + ".tmp");
  try {
    const file = await open(temp, "wx", 0o600);
    try {
      await file.writeFile(encoded);
      await file.sync();
    } finally { await file.close(); }
    await rename(temp, path);
    await syncDirectory(directory);
  } finally { await rm(temp, { force: true }); }
}

/** One active writer per persistent instance directory. Flush on change,
 * coalescing bursts during I/O. Idle servers do no work. */
export async function startUsageCheckpoint(
  directory: string, store: AiUsageStore, connections: UsageConnection[],
) {
  const path = join(directory, "usage-v1.json");
  let saved: UsageCheckpoint = [];
  try { saved = await readCheckpoint(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      logger.warn("Could not restore AI usage checkpoint, waiting for new reports");
    }
  }
  store.syncConnections(connections, saved);
  let dirty = false;
  let pending: Promise<void> | undefined;
  function schedule() {
    dirty = true;
    if (pending) return;
    pending = trackIdleWork((async () => {
      while (dirty) {
        dirty = false;
        try { await saveCheckpoint(directory, path, store.checkpoint()); }
        catch { logger.warn("Could not save AI usage checkpoint"); }
      }
    })()).finally(() => {
      pending = undefined;
      if (dirty) schedule();
    });
  }
  store.onChange(schedule);
  return async () => {
    store.onChange(undefined);
    while (pending) await pending;
  };
}

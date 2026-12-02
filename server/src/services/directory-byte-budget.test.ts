import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendFile, stat } from "node:fs/promises";
import { createDirectoryByteLedger, enforceDirectoryByteBudget, parseByteSize, readByteBudgetEnv } from "./directory-byte-budget.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function file(root: string, name: string, bytes: number, ageMinutes: number, now: Date) {
  const target = path.join(root, name);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, Buffer.alloc(bytes, 1));
  const at = new Date(now.getTime() - ageMinutes * 60_000);
  await utimes(target, at, at);
  return target;
}

async function listAll(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries.filter(entry => entry.isFile()).map(entry => entry.name).sort();
}

describe("enforceDirectoryByteBudget", () => {
  it("removes the oldest files first until the directory fits its budget", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "byte-budget-")); roots.push(root);
    const now = new Date();
    await file(root, "c1/a1/oldest.ndjson", 400, 300, now);
    await file(root, "c1/a2/older.ndjson", 400, 200, now);
    await file(root, "c2/a1/newer.ndjson", 400, 100, now);
    await file(root, "c2/a1/newest.ndjson", 400, 60, now);
    const result = await enforceDirectoryByteBudget(root, { maxBytes: 900, now });
    expect(result).toMatchObject({ totalBytes: 1600, removedFiles: 2, removedBytes: 800, remainingBytes: 800 });
    expect(await listAll(root)).toEqual(["newer.ndjson", "newest.ndjson"]);
  });

  it("never removes files still being written, even over budget", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "byte-budget-")); roots.push(root);
    const now = new Date();
    await file(root, "old.ndjson", 100, 120, now);
    await file(root, "live.ndjson", 1000, 1, now);
    const result = await enforceDirectoryByteBudget(root, { maxBytes: 500, now });
    expect(result.removedFiles).toBe(1);
    expect(result.remainingBytes).toBe(1000);
    expect(await listAll(root)).toEqual(["live.ndjson"]);
  });

  it("honors protected paths and a missing directory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "byte-budget-")); roots.push(root);
    const now = new Date();
    const keep = await file(root, "keep.restore", 600, 300, now);
    await file(root, "drop.ndjson", 600, 200, now);
    const result = await enforceDirectoryByteBudget(root, { maxBytes: 700, now, protect: target => target === keep });
    expect(result.removedFiles).toBe(1);
    expect(await listAll(root)).toEqual(["keep.restore"]);
    expect((await enforceDirectoryByteBudget(path.join(root, "missing"), { maxBytes: 1 })).totalBytes).toBe(0);
  });

  it("does nothing when the cap is disabled", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "byte-budget-")); roots.push(root);
    await file(root, "a.ndjson", 100, 300, new Date());
    expect((await enforceDirectoryByteBudget(root, { maxBytes: 0 })).removedFiles).toBe(0);
  });
});

async function directoryBytes(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  let total = 0;
  for (const entry of entries) if (entry.isFile()) total += (await stat(path.join(entry.parentPath, entry.name))).size;
  return total;
}

describe("createDirectoryByteLedger", () => {
  it("keeps a continuously appended live log under the budget", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "byte-ledger-")); roots.push(root);
    const ledger = createDirectoryByteLedger(root, { maxBytes: 4096, pruneCooldownMs: 0 });
    const live = path.join(root, "live.ndjson");
    const line = `${"x".repeat(99)}\n`;
    let admitted = 0;
    let refused = 0;
    // Sustained writes far beyond the budget (40 KiB into 4 KiB).
    for (let index = 0; index < 400; index += 1) {
      if (await ledger.admit(line.length)) { await appendFile(live, line); ledger.commit(line.length); admitted += 1; }
      else refused += 1;
      expect(await directoryBytes(root)).toBeLessThanOrEqual(4096);
    }
    expect(admitted).toBe(40);
    expect(refused).toBe(360);
    expect((await stat(live)).size).toBe(4000);
  });

  it("frees room by removing old closed logs before refusing a write", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "byte-ledger-")); roots.push(root);
    const now = new Date();
    await file(root, "c/old.ndjson", 3000, 120, now);
    const ledger = createDirectoryByteLedger(root, { maxBytes: 4096, pruneCooldownMs: 0, now: () => now });
    expect(await ledger.admit(1000)).toBe(true);
    await file(root, "c/live.ndjson", 1000, 0, now);
    ledger.commit(1000);
    expect(ledger.usedBytes()).toBe(4000);
    // The next write does not fit: the closed log goes, the live write is admitted.
    expect(await ledger.admit(500)).toBe(true);
    expect(await listAll(root)).toEqual(["live.ndjson"]);
    expect(ledger.usedBytes()).toBe(1500);
  });

  it("refuses without rescanning during the cooldown and releases failed writes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "byte-ledger-")); roots.push(root);
    let nowMs = Date.now();
    await file(root, "live.ndjson", 900, 0, new Date(nowMs));
    const ledger = createDirectoryByteLedger(root, { maxBytes: 1000, pruneCooldownMs: 5_000, now: () => new Date(nowMs) });
    expect(await ledger.admit(200)).toBe(false);
    await file(root, "old.ndjson", 1, 600, new Date(nowMs));
    expect(await ledger.admit(50)).toBe(true);
    ledger.release(50);
    expect(ledger.usedBytes()).toBe(900);
    nowMs += 10_000;
    expect(await ledger.admit(200)).toBe(false);
  });

  it("keeps an append admitted before a rescan reserved across it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "byte-ledger-")); roots.push(root);
    const ledger = createDirectoryByteLedger(root, { maxBytes: 512, pruneCooldownMs: 0 });
    const live = path.join(root, "live.ndjson");
    // First append is admitted but its write has not landed yet.
    expect(await ledger.admit(400)).toBe(true);
    // The pressure worker reconciles independently of append completion.
    await ledger.enforce();
    expect(ledger.usedBytes()).toBe(400);
    expect(ledger.outstandingBytes()).toBe(400);
    // A second 400-byte append no longer fits the budget.
    expect(await ledger.admit(400)).toBe(false);
    await appendFile(live, Buffer.alloc(400, 1));
    ledger.commit(400);
    expect(ledger.outstandingBytes()).toBe(0);
    await ledger.enforce();
    expect(ledger.usedBytes()).toBe(400);
    expect(await ledger.admit(400)).toBe(false);
    expect(await directoryBytes(root)).toBeLessThanOrEqual(512);
  });

  it("counts an append that lands while a rescan is running", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "byte-ledger-")); roots.push(root);
    const ledger = createDirectoryByteLedger(root, { maxBytes: 512, pruneCooldownMs: 0 });
    expect(await ledger.admit(300)).toBe(true);
    // Start the scan, then let the write land and commit before it settles.
    const scan = ledger.enforce();
    ledger.commit(300);
    await scan;
    await appendFile(path.join(root, "live.ndjson"), Buffer.alloc(300, 1));
    expect(ledger.usedBytes()).toBeGreaterThanOrEqual(300);
    expect(await ledger.admit(300)).toBe(false);
    expect(await directoryBytes(root)).toBeLessThanOrEqual(512);
  });

  it("admits everything when the cap is disabled", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "byte-ledger-")); roots.push(root);
    const ledger = createDirectoryByteLedger(root, { maxBytes: 0 });
    expect(await ledger.admit(10 ** 9)).toBe(true);
  });
});

describe("parseByteSize", () => {
  it.each([["1024", 1024], ["512MiB", 512 * 1024 ** 2], ["2G", 2 * 1024 ** 3], ["0", 0], ["1.5k", 1536]])("%s", (raw, bytes) => {
    expect(parseByteSize(raw)).toBe(bytes);
  });
  it("rejects garbage and keeps the default", () => {
    expect(parseByteSize("lots")).toBeNull();
    expect(readByteBudgetEnv("X", 42, { X: "-5" })).toBe(42);
    expect(readByteBudgetEnv("X", 42, { X: "0" })).toBe(0);
  });
});

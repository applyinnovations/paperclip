import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { enforceDirectoryByteBudget, parseByteSize, readByteBudgetEnv } from "./directory-byte-budget.js";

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

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discardTestDirInBackground } from "./test-dir-discard.js";

const roots: string[] = [];
function scratchDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-test-dir-discard-"));
  roots.push(root);
  const dir = path.join(root, "cluster");
  fs.mkdirSync(path.join(dir, "data", "base"), { recursive: true });
  fs.writeFileSync(path.join(dir, "data", "base", "16384"), "");
  return dir;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function waitForGone(target: string): Promise<void> {
  for (let i = 0; i < 600 && fs.existsSync(target); i++) await new Promise((resolve) => setTimeout(resolve, 25));
}

describe.skipIf(process.platform === "win32")("discardTestDirInBackground", () => {
  it("frees the path at once and deletes the renamed directory in the background", async () => {
    const dir = scratchDir();
    const removeNow = vi.fn(async () => {});
    let removed: string | undefined;

    await discardTestDirInBackground(dir, removeNow, { spawnRemove: (target) => { removed = target; } });

    expect(fs.existsSync(dir)).toBe(false);
    expect(removed).toMatch(new RegExp(`^${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.discard-[0-9a-f]{8}$`));
    expect(fs.existsSync(path.join(removed!, "data", "base", "16384"))).toBe(true);
    expect(removeNow).not.toHaveBeenCalled();
  });

  it("removes the directory with the real detached rm", async () => {
    const dir = scratchDir();
    const parent = path.dirname(dir);

    await discardTestDirInBackground(dir, async () => { throw new Error("not expected"); });

    expect(fs.existsSync(dir)).toBe(false);
    for (const entry of fs.readdirSync(parent)) await waitForGone(path.join(parent, entry));
    expect(fs.readdirSync(parent)).toEqual([]);
  }, 30_000);

  it("still removes the directory when rm is not on PATH", async () => {
    const dir = scratchDir();
    const parent = path.dirname(dir);
    const savedPath = process.env.PATH;
    process.env.PATH = path.join(parent, "no-such-bin");
    try {
      await discardTestDirInBackground(dir, async () => { throw new Error("not expected"); });
    } finally {
      process.env.PATH = savedPath;
    }

    expect(fs.existsSync(dir)).toBe(false);
    for (const entry of fs.readdirSync(parent)) await waitForGone(path.join(parent, entry));
    expect(fs.readdirSync(parent)).toEqual([]);
  }, 30_000);

  it("deletes the renamed directory in place when the background delete cannot start", async () => {
    const dir = scratchDir();
    const removeNow = vi.fn(async (target: string) => { fs.rmSync(target, { recursive: true, force: true }); });

    await discardTestDirInBackground(dir, removeNow, { spawnRemove: () => { throw new Error("spawn failed"); } });

    expect(removeNow).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(path.dirname(dir))).toEqual([]);
  });

  it("is a no-op for a directory that is already gone", async () => {
    const dir = scratchDir();
    fs.rmSync(dir, { recursive: true });
    const removeNow = vi.fn(async () => {});
    const spawnRemove = vi.fn();

    await discardTestDirInBackground(dir, removeNow, { spawnRemove });

    expect(removeNow).not.toHaveBeenCalled();
    expect(spawnRemove).not.toHaveBeenCalled();
  });

  it("deletes in place on Windows", async () => {
    const dir = scratchDir();
    const removeNow = vi.fn(async () => {});
    const spawnRemove = vi.fn();

    await discardTestDirInBackground(dir, removeNow, { platform: "win32", spawnRemove });

    expect(removeNow).toHaveBeenCalledWith(dir);
    expect(spawnRemove).not.toHaveBeenCalled();
    expect(fs.existsSync(dir)).toBe(true);
  });
});

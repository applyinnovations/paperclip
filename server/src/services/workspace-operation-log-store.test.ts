import { promises as fsp } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalFileWorkspaceOperationLogStore } from "./workspace-operation-log-store.js";
import { createDirectoryByteLedger } from "./directory-byte-budget.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

function enospc() {
  return Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
}

describe("workspace operation log store on a full disk", () => {
  it("begins, appends and finalizes without throwing when the log file cannot be created", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "op-log-")); roots.push(root);
    const store = createLocalFileWorkspaceOperationLogStore(root);
    vi.spyOn(fsp, "writeFile").mockRejectedValueOnce(enospc());
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const handle = await store.begin({ companyId: "company", operationId: "cleanup-1" });
    await expect(store.append(handle, { stream: "stdout", chunk: "git worktree remove", ts: new Date().toISOString() })).resolves.toBeUndefined();
    await expect(store.finalize(handle)).resolves.toEqual({ bytes: 0, compressed: false });
    expect(stderr.mock.calls.map(call => String(call[0])).join("")).toContain("git worktree remove");
  });

  it("degrades an append that hits ENOSPC and still finalizes the bytes already written", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "op-log-")); roots.push(root);
    const store = createLocalFileWorkspaceOperationLogStore(root);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const handle = await store.begin({ companyId: "company", operationId: "cleanup-2" });
    await store.append(handle, { stream: "stdout", chunk: "first", ts: "t" });
    vi.spyOn(fsp, "appendFile").mockRejectedValueOnce(enospc());
    await expect(store.append(handle, { stream: "stderr", chunk: "second", ts: "t" })).resolves.toBeUndefined();
    // Later appends stay on stderr; the file keeps its first line intact.
    await store.append(handle, { stream: "stderr", chunk: "third", ts: "t" });
    const summary = await store.finalize(handle);
    const content = await readFile(path.join(root, handle.logRef), "utf8");
    expect(content).toContain("first");
    expect(content).not.toContain("third");
    expect(summary.bytes).toBe(Buffer.byteLength(content));
  });

  it("still surfaces unrelated errors", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "op-log-")); roots.push(root);
    const store = createLocalFileWorkspaceOperationLogStore(root);
    vi.spyOn(fsp, "writeFile").mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
    await expect(store.begin({ companyId: "company", operationId: "x" })).rejects.toThrow("denied");
  });
});

describe("workspace operation log byte cap", () => {
  it("diverts appends beyond the hard cap to stderr so a live log cannot outgrow it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "op-log-")); roots.push(root);
    const store = createLocalFileWorkspaceOperationLogStore(root, {
      byteBudget: createDirectoryByteLedger(root, { maxBytes: 2048, pruneCooldownMs: 0 }),
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const handle = await store.begin({ companyId: "company", operationId: "long-op" });
    for (let index = 0; index < 200; index += 1) {
      await store.append(handle, { stream: "stdout", chunk: `line ${index} ${"y".repeat(60)}`, ts: "t" });
    }
    const summary = await store.finalize(handle);
    expect(summary.bytes).toBeLessThanOrEqual(2048);
    expect((await readFile(path.join(root, handle.logRef))).length).toBeLessThanOrEqual(2048);
    expect(stderr.mock.calls.map(call => String(call[0])).join("")).toContain("line 199");
  });
});

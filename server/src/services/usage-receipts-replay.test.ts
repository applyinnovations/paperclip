import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../middleware/logger.js";
import { replayUsageReceipts, spoolUsageReceipt, type UsageReceiptEnvelope } from "./usage-receipts.js";

function makeEnvelope(overrides: Partial<UsageReceiptEnvelope> = {}): UsageReceiptEnvelope {
  return {
    schema: "paperclip/accounting-receipt/v1",
    id: randomUUID(),
    companyId: randomUUID(),
    runId: randomUUID(),
    sourceId: randomUUID(),
    sequence: 1,
    receivedAt: new Date().toISOString(),
    adapterType: "process",
    receipt: {
      complete: true,
      usageBasis: "per_run",
      usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 2 },
      provider: "test",
      biller: "test",
      model: "test",
      billingType: "metered_api",
      costUsd: 0.01,
      costStatus: "reported",
      pricingProvenance: { source: "provider_reported", version: "test" },
    },
    ...overrides,
  };
}

describe("replayUsageReceipts", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "usage-receipts-replay-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(directory, { force: true, recursive: true });
  });

  it("treats ENOENT on lstat as already consumed without erroring or rotating", async () => {
    const envelope = makeEnvelope();
    const receiptPath = await spoolUsageReceipt(envelope, directory);
    const receiptFile = path.basename(receiptPath);

    const realLstat = fs.lstat.bind(fs);
    const realRm = fs.rm.bind(fs);
    const renameSpy = vi.spyOn(fs, "rename");
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => undefined as never);
    vi.spyOn(fs, "lstat").mockImplementation(async (target, ...args) => {
      if (String(target) === receiptPath) {
        await realRm(receiptPath, { force: true });
      }
      return realLstat(target, ...args);
    });

    const db = { transaction: vi.fn() } as unknown as Db;
    const result = await replayUsageReceipts(db, directory);

    expect(result).toEqual({ replayed: 0, failed: 0 });
    expect(db.transaction).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(renameSpy).not.toHaveBeenCalled();
    expect(debugSpy).toHaveBeenCalledWith(
      expect.objectContaining({ receiptFile, code: "ENOENT" }),
      expect.any(String),
    );
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it("treats ENOENT on readFile as already consumed and continues remaining entries", async () => {
    const vanished = makeEnvelope();
    const persistedFail = makeEnvelope();
    const vanishedPath = await spoolUsageReceipt(vanished, directory);
    const failPath = await spoolUsageReceipt(persistedFail, directory);
    const vanishedFile = path.basename(vanishedPath);
    const failFile = path.basename(failPath);

    const realReadFile = fs.readFile.bind(fs);
    const realRm = fs.rm.bind(fs);
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => undefined as never);
    vi.spyOn(fs, "readFile").mockImplementation(async (target, ...args) => {
      if (String(target) === vanishedPath) {
        await realRm(vanishedPath, { force: true });
      }
      return realReadFile(target as Parameters<typeof fs.readFile>[0], ...(args as []));
    });

    const db = {
      transaction: vi.fn().mockRejectedValue(new Error("Database unavailable")),
    } as unknown as Db;

    const result = await replayUsageReceipts(db, directory);

    expect(result).toEqual({ replayed: 0, failed: 1 });
    expect(debugSpy).toHaveBeenCalledWith(
      expect.objectContaining({ receiptFile: vanishedFile, code: "ENOENT" }),
      expect.any(String),
    );
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ receiptFile: failFile }),
      "Accounting spool receipt remains pending",
    );
    const remaining = await fs.readdir(directory);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatch(/^retry-\d+-[0-9a-f-]+\.json$/);
  });

  it("counts a real persist failure, rotates to retry-*, and logs at error level", async () => {
    const envelope = makeEnvelope();
    const receiptPath = await spoolUsageReceipt(envelope, directory);
    const receiptFile = path.basename(receiptPath);
    const dbError = new Error("Database unavailable");

    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
    const db = {
      transaction: vi.fn().mockRejectedValue(dbError),
    } as unknown as Db;

    const result = await replayUsageReceipts(db, directory);

    expect(result).toEqual({ replayed: 0, failed: 1 });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ err: dbError, receiptFile }),
      "Accounting spool receipt remains pending",
    );
    const remaining = await fs.readdir(directory);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatch(/^retry-\d+-[0-9a-f-]+\.json$/);
    const rotated = JSON.parse(await fs.readFile(path.join(directory, remaining[0]), "utf8"));
    expect(rotated).toEqual(envelope);
  });

  it("does not swallow an ENOENT raised from inside persistUsageReceipt", async () => {
    const envelope = makeEnvelope();
    const receiptPath = await spoolUsageReceipt(envelope, directory);
    const receiptFile = path.basename(receiptPath);
    const persistEnoent = Object.assign(new Error("Missing referenced resource"), { code: "ENOENT" });

    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => undefined as never);
    const db = {
      transaction: vi.fn().mockRejectedValue(persistEnoent),
    } as unknown as Db;

    const result = await replayUsageReceipts(db, directory);

    expect(result).toEqual({ replayed: 0, failed: 1 });
    expect(debugSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ err: persistEnoent, receiptFile }),
      "Accounting spool receipt remains pending",
    );
    const remaining = await fs.readdir(directory);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatch(/^retry-\d+-[0-9a-f-]+\.json$/);
  });

  it("still fails, rotates, and logs error on non-ENOENT read errors and invalid JSON", async () => {
    const badPath = path.join(directory, "corrupt.json");
    await fs.writeFile(badPath, "{not valid json", "utf8");
    const unreadablePath = await spoolUsageReceipt(makeEnvelope(), directory);
    const unreadableFile = path.basename(unreadablePath);
    const realReadFile = fs.readFile.bind(fs);
    const eacces = Object.assign(new Error("Permission denied"), { code: "EACCES" });
    vi.spyOn(fs, "readFile").mockImplementation(async (target, ...args) => {
      if (String(target) === unreadablePath) throw eacces;
      return realReadFile(target as Parameters<typeof fs.readFile>[0], ...(args as []));
    });

    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => undefined as never);
    const db = { transaction: vi.fn() } as unknown as Db;

    const result = await replayUsageReceipts(db, directory);

    expect(result).toEqual({ replayed: 0, failed: 2 });
    expect(db.transaction).not.toHaveBeenCalled();
    expect(debugSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ receiptFile: "corrupt.json" }),
      "Accounting spool receipt remains pending",
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ err: eacces, receiptFile: unreadableFile }),
      "Accounting spool receipt remains pending",
    );
    const remaining = await fs.readdir(directory);
    expect(remaining).toHaveLength(2);
    for (const file of remaining) {
      expect(file).toMatch(/^retry-\d+-[0-9a-f-]+\.json$/);
    }
  });
});

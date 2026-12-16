import { expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { providerPaused, recordProviderLease, watchProviderHolds } from "./provider-lease-signal.js";

it("does no lease-side SQL when idle and trips only the failing company's environment before awaiting storage", async () => {
  const transaction = vi.fn(async () => {});
  const db = { transaction } as unknown as Db;
  await recordProviderLease(db, "first", "sandbox", true);
  watchProviderHolds(db, "first", true);
  await recordProviderLease(db, "second", "sandbox", true);
  expect(transaction).not.toHaveBeenCalled();
  const failed = recordProviderLease(db, "first", "sandbox", false);
  expect(providerPaused(db, "first", "sandbox")).toBe(true);
  expect(providerPaused(db, "first", "another")).toBe(false);
  expect(providerPaused(db, "second", "sandbox")).toBe(false);
  await failed;
  watchProviderHolds(db, "first", false);
  await recordProviderLease(db, "first", "sandbox", true);
  expect(transaction).toHaveBeenCalledTimes(1);
});

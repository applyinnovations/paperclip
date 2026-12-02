import { describe, expect, it } from "vitest";
import { parseReviewedSha, parseReviewedShas, parseReviewedTarget } from "./reviewed-sha.js";

const SHA_A = "0123456789abcdef0123456789abcdef01234567";
const SHA_B = "fedcba9876543210fedcba9876543210fedcba98";
const SHA_C = "00112233445566778899aabbccddeeff00112233";

describe("parseReviewedSha", () => {
  it("returns null for empty or missing bodies", () => {
    expect(parseReviewedSha(undefined)).toBeNull();
    expect(parseReviewedSha(null)).toBeNull();
    expect(parseReviewedSha("")).toBeNull();
    expect(parseReviewedSha("Looks good to me.")).toBeNull();
  });

  it("reads a trailer line anywhere in the body", () => {
    expect(parseReviewedSha(`Reviewed-SHA: ${SHA_A}`)).toBe(SHA_A);
    expect(parseReviewedSha(`Approved.\n\nReviewed-SHA: ${SHA_A}\n`)).toBe(SHA_A);
    expect(parseReviewedSha(`Approved.\r\nReviewed-SHA: ${SHA_A}\r\nThanks`)).toBe(SHA_A);
  });

  it("matches the key case-insensitively and trims whitespace", () => {
    expect(parseReviewedSha(`reviewed-sha:${SHA_A}`)).toBe(SHA_A);
    expect(parseReviewedSha(`  REVIEWED-SHA  :   ${SHA_A}  \t`)).toBe(SHA_A);
  });

  it("requires exactly 40 lowercase hex characters", () => {
    expect(parseReviewedSha(`Reviewed-SHA: ${SHA_A.slice(0, 39)}`)).toBeNull();
    expect(parseReviewedSha(`Reviewed-SHA: ${SHA_A}0`)).toBeNull();
    expect(parseReviewedSha(`Reviewed-SHA: ${SHA_A.toUpperCase()}`)).toBeNull();
    expect(parseReviewedSha(`Reviewed-SHA: ${SHA_A.slice(0, 39)}g`)).toBeNull();
    expect(parseReviewedSha(`Reviewed-SHA: ${SHA_A} extra`)).toBeNull();
    expect(parseReviewedSha("Reviewed-SHA:")).toBeNull();
  });

  it("ignores the key when it is not at the start of the line", () => {
    expect(parseReviewedSha(`Note Reviewed-SHA: ${SHA_A}`)).toBeNull();
    expect(parseReviewedSha(`> Reviewed-SHA: ${SHA_A}`)).toBeNull();
  });

  it("uses the last trailer line when several are present", () => {
    expect(parseReviewedSha(`Reviewed-SHA: ${SHA_A}\nReviewed-SHA: ${SHA_B}`)).toBe(SHA_B);
    expect(parseReviewedSha(`Reviewed-SHA: ${SHA_A}\nReviewed-SHA: not-a-sha`)).toBeNull();
  });
});

describe("parseReviewedShas", () => {
  it("is empty when the body names no reviewed commit", () => {
    expect(parseReviewedShas(undefined)).toEqual([]);
    expect(parseReviewedShas(null)).toEqual([]);
    expect(parseReviewedShas("Looks good to me.")).toEqual([]);
  });

  it("returns one commit per line, in order, ending with the governing line", () => {
    expect(parseReviewedShas(`Reviewed-SHA: ${SHA_A}`)).toEqual([SHA_A]);
    expect(parseReviewedShas(`Approved both PRs.\nReviewed-SHA: ${SHA_A}\r\nreviewed-sha:${SHA_B}\n`)).toEqual([SHA_A, SHA_B]);
  });

  it("drops duplicates and keeps the last line last", () => {
    expect(parseReviewedShas(`Reviewed-SHA: ${SHA_B}\nReviewed-SHA: ${SHA_A}\nReviewed-SHA: ${SHA_B}`)).toEqual([SHA_A, SHA_B]);
  });

  it("skips invalid earlier lines", () => {
    expect(parseReviewedShas(`Reviewed-SHA: nope\nReviewed-SHA: ${SHA_A}\nReviewed-SHA: ${SHA_C}`)).toEqual([SHA_A, SHA_C]);
  });

  it("is empty when the last line is not a valid SHA, like parseReviewedSha", () => {
    expect(parseReviewedShas(`Reviewed-SHA: ${SHA_A}\nReviewed-SHA: not-a-sha`)).toEqual([]);
  });
});

describe("parseReviewedTarget", () => {
  it("returns null without a no-pr line", () => {
    expect(parseReviewedTarget(undefined)).toBeNull();
    expect(parseReviewedTarget("")).toBeNull();
    expect(parseReviewedTarget("Looks good. no-pr")).toBeNull();
    expect(parseReviewedTarget("Reviewed-Target: pr")).toBeNull();
    expect(parseReviewedTarget("Reviewed-Target: no-pr please")).toBeNull();
  });

  it("reads the line case-insensitively, ignoring whitespace", () => {
    expect(parseReviewedTarget("Approved.\n\nReviewed-Target: no-pr")).toBe("no-pr");
    expect(parseReviewedTarget("  reviewed-target :  NO-PR  \r\n")).toBe("no-pr");
  });

  it("uses the last line when several are present", () => {
    expect(parseReviewedTarget("Reviewed-Target: no-pr\nReviewed-Target: other")).toBeNull();
    expect(parseReviewedTarget("Reviewed-Target: other\nReviewed-Target: no-pr")).toBe("no-pr");
  });
});

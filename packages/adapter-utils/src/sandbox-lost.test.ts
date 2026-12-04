import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { requireSuccessfulResult } from "./command-managed-runtime.js";
import {
  isSandboxLostError,
  isSandboxLostOutput,
  SANDBOX_LOST_ERROR_CODE,
  SANDBOX_LOST_MARKER,
} from "./sandbox-lost.js";
import type { RunProcessResult } from "./server-utils.js";

const LOST_STDERR =
  `${SANDBOX_LOST_MARKER} The sandbox pod was lost mid-run: Sandbox pod pc-1 no longer exists ` +
  "(Sandbox expired at 2026-12-01T14:42:10.000Z). Its workspace cannot be recovered from this lease; " +
  "a new lease is required.\n";

function result(overrides: Partial<RunProcessResult>): RunProcessResult {
  return { exitCode: null, signal: null, timedOut: false, stdout: "", stderr: "", pid: null, startedAt: null, ...overrides };
}

describe("lost sandbox on the host", () => {
  it("uses the same marker as the Kubernetes provider", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const providerSource = await readFile(
      path.join(here, "../../plugins/sandbox-providers/kubernetes/src/pod-identity.ts"),
      "utf8",
    );
    expect(providerSource).toContain(`export const SANDBOX_LOST_MARKER = ${JSON.stringify(SANDBOX_LOST_MARKER)};`);
  });

  // APP-1691: a restore against an expired Sandbox failed in 12 s but read
  // "timed out after 600000ms", which sent the diagnosis the wrong way.
  it("reports a lost sandbox as gone, never as a timeout of the command budget", () => {
    let thrown: unknown;
    try {
      requireSuccessfulResult(result({ stderr: LOST_STDERR }), "git export", 600_000);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain("git export failed: the sandbox is gone");
    expect(message).toContain("Sandbox expired at 2026-12-01T14:42:10.000Z");
    expect(message).not.toContain("timed out");
    expect(isSandboxLostError(thrown)).toBe(true);
    expect(thrown).toMatchObject({ code: SANDBOX_LOST_ERROR_CODE, timedOut: false });
  });

  it("leaves a real timeout and an ordinary failure as they were", () => {
    expect(() => requireSuccessfulResult(result({ timedOut: true, stderr: "slow" }), "git export", 600_000))
      .toThrow("git export timed out after 600000ms");
    let thrown: unknown;
    try {
      requireSuccessfulResult(result({ exitCode: 1, stderr: "fatal: bad ref" }), "git export");
    } catch (error) {
      thrown = error;
    }
    expect((thrown as Error).message).toContain("git export failed with exit code 1");
    expect(isSandboxLostError(thrown)).toBe(false);
  });

  it("finds the lost-sandbox code through a wrapping error's cause", () => {
    const inner = Object.assign(new Error("gone"), { code: SANDBOX_LOST_ERROR_CODE });
    expect(isSandboxLostError(new Error("restore failed", { cause: inner }))).toBe(true);
    expect(isSandboxLostOutput(LOST_STDERR)).toBe(true);
    expect(isSandboxLostOutput("Unexpected server response: 404")).toBe(false);
  });

  // A native file sync loss reaches the host as the provider's plain Error,
  // rebuilt by the plugin RPC with a numeric JSON-RPC code (APP-1691 review).
  it("recognizes a provider loss carried only in the message, directly or wrapped", () => {
    const rpcError = Object.assign(new Error(LOST_STDERR.trim()), { name: "JsonRpcCallError", code: -32000 });
    expect(isSandboxLostError(rpcError)).toBe(true);
    expect(isSandboxLostError(new Error("workspace transfer failed", { cause: rpcError }))).toBe(true);
    expect(isSandboxLostError(Object.assign(new Error("Unexpected server response: 404"), { code: -32000 }))).toBe(false);
  });
});

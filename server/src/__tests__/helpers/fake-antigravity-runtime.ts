import { spawn, type SpawnOptions } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Google credential refresh runs only through the pinned Antigravity client
 * (`agy acp`): the server never exchanges a refresh token itself. Test hosts do
 * not carry that runtime, so suites that exercise refresh, identity checks and
 * credential writeback replace the verified installation with a deterministic
 * peer (fake-agy-refresh.mjs) while every other step, including staging,
 * process retirement and rotation handoff, runs the real Runner code.
 *
 * Use it from a test file with:
 *
 *   vi.mock("<relative>/packages/paperclip-runner/src/drivers/acpx/installation-integrity.js", async importOriginal => {
 *     const { withFakeAntigravityRuntime } = await import("<relative>/helpers/fake-antigravity-runtime.js");
 *     return withFakeAntigravityRuntime(await importOriginal());
 *   });
 */
export interface FakeAgyRefresh {
  /** Refresh token the client writes back; defaults to the staged token. */
  rotate?: string;
  /** Google account the fresh sign-in reports; null omits it. */
  email?: string | null;
  /** Google refuses the refresh, so the client cannot open a session. */
  fail?: boolean;
}

const PEER = fileURLToPath(new URL("./fake-agy-refresh.mjs", import.meta.url));
// Loaded at runtime like server/src/vendor/paperclip-runner, so the server's
// typecheck never pulls Runner sources into its program.
const PROFILES = new URL("../../../../packages/paperclip-runner/src/drivers/acpx/generated-profiles.ts", import.meta.url);

/** The parts of the Runner's `NativeAcpxDistributionInput` the fake reads. */
interface DistributionInput {
  readonly fixedArguments: readonly string[];
  readonly expectedClosureSha256: string;
  readonly storeFamily?: string;
}
type InstallationIntegrity = { verifyNativeAcpxInstallation: (input: DistributionInput) => Promise<unknown> };

class FakeAntigravityRuntime {
  /** The pinned runtime version the client must report; set when the mock loads. */
  version = "";
  /** Behaviour for refreshes not given one with `next`. */
  defaults: FakeAgyRefresh = { email: "alice@example.test" };
  private readonly queued: FakeAgyRefresh[] = [];
  /** Refresh token staged for each client launch, in order. */
  readonly staged: string[] = [];

  /** Queue the behaviour of the next refreshes, one per launch. */
  next(...refreshes: FakeAgyRefresh[]) { this.queued.push(...refreshes); return this; }

  get launches() { return this.staged.length; }

  reset(defaults: FakeAgyRefresh = { email: "alice@example.test" }) {
    this.defaults = defaults;
    this.queued.length = 0;
    this.staged.length = 0;
  }

  installation(input: DistributionInput) {
    const fixedArguments = [...input.fixedArguments];
    const home = fixedArguments[fixedArguments.indexOf("--gemini-dir") + 1]!;
    return {
      commandDigest: `sha256:${input.expectedClosureSha256}`,
      openCommand: async () => ({
        spawn: (args: readonly string[] = [], options: SpawnOptions = {}) => {
          const token = JSON.parse(readFileSync(join(home, "antigravity-cli", "antigravity-oauth-token"), "utf8"));
          this.staged.push(token.token.refresh_token);
          const behaviour = { ...this.defaults, ...this.queued.shift(), version: this.version };
          return spawn(process.execPath, [PEER, JSON.stringify(behaviour), ...fixedArguments, ...args], options);
        },
        close: async () => undefined,
      }),
    };
  }
}

export const fakeAgy = new FakeAntigravityRuntime();

/** Replace only the Antigravity installation; other providers stay verified. */
export async function withFakeAntigravityRuntime<T extends InstallationIntegrity>(actual: T): Promise<T> {
  fakeAgy.version = ((await import(PROFILES.href)) as { ANTIGRAVITY_RUNTIME_VERSION: string }).ANTIGRAVITY_RUNTIME_VERSION;
  return {
    ...actual,
    verifyNativeAcpxInstallation: async (input: DistributionInput) => input.storeFamily === "antigravity"
      ? fakeAgy.installation(input)
      : actual.verifyNativeAcpxInstallation(input),
  };
}

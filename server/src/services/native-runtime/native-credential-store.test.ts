import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { constants, existsSync, renameSync, symlinkSync } from "node:fs";
import { mkdtemp, realpath, mkdir, writeFile, rm, symlink, chmod, readFile, lstat, rename } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { createNativeCredentialStore } from "./native-credential-store.js";

// Swaps an ancestor for a symlink right after the confined walk has opened it (in-process reads).
const swap = vi.hoisted(() => ({ armed: undefined as undefined | { home: string; away: string; target: string } }));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open = (async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    const armed = swap.armed, [path, flags] = args;
    if (armed && typeof path === "string" && path.startsWith("/proc/self/fd/") && path.endsWith(`/${basename(armed.home)}`)
      && typeof flags === "number" && flags & constants.O_DIRECTORY && !existsSync(armed.away)) {
      renameSync(armed.home, armed.away); symlinkSync(armed.target, armed.home);
    }
    return handle;
  }) as typeof actual.open;
  return { ...actual, default: { ...actual, open }, open };
});
// The same swap for node -e children (local cleanup and every remote command), preloaded via NODE_OPTIONS.
const CHILD_SWAP_HOOK = `
const fs = require('node:fs'), path = require('node:path'), openSync = fs.openSync;
const { SWAP_HOME: home, SWAP_AWAY: away, SWAP_TARGET: target } = process.env;
fs.openSync = function (file, flags, ...rest) {
  const fd = openSync.call(fs, file, flags, ...rest);
  if (home && typeof file === 'string' && file.startsWith('/proc/self/fd/') && file.endsWith('/' + path.basename(home))
    && flags & fs.constants.O_DIRECTORY && !fs.existsSync(away)) { fs.renameSync(home, away); fs.symlinkSync(target, home); }
  return fd;
};`;

const execute = promisify(execFile), roots: string[] = [], nodeOptions = process.env.NODE_OPTIONS;
afterEach(async () => {
  swap.armed = undefined;
  for (const key of ["SWAP_HOME", "SWAP_AWAY", "SWAP_TARGET"]) delete process.env[key];
  if (nodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = nodeOptions;
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
async function fixture(target: "local" | "ssh" | "sandbox", filename: "auth.json" | "acp_token.json" = "auth.json") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-credential-store-"))); roots.push(root);
  const localHome = join(root, "local"), remoteHome = join(root, "remote");
  await mkdir(localHome); await mkdir(remoteHome);
  const home = target === "local" ? localHome : remoteHome;
  const runner = { execute: vi.fn(async (request: { command: string; args: string[]; bypassSession?: boolean; timeoutMs?: number }) => {
    expect(request.bypassSession).toBe(true); expect(request.timeoutMs).toBe(10_000);
    try {
      const result = await execute(request.command, request.args, { timeout: request.timeoutMs });
      return { exitCode: 0, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      return { exitCode: (error as { code: number }).code, stdout: "", stderr: "" };
    }
  }) };
  return { root, home, runner, store: createNativeCredentialStore({ filename, localHome,
    ...(target === "local" ? {} : { remoteHome, runner: runner as never }) }) };
}

it.each(["local", "ssh", "sandbox"] as const)("exports %s snapshots only on demand and removes them after retirement", async target => {
  const { home, runner, store } = await fixture(target);
  expect(runner.execute).not.toHaveBeenCalled();
  await writeFile(join(home, "auth.json"), '{"tokens":{"refresh_token":"synthetic"}}', { mode: 0o600 });
  expect(await store.read()).toContain("synthetic");
  await store.remove();
  await expect(store.read()).rejects.toMatchObject({ code: "ENOENT" });
});

it.each((["auth.json", "acp_token.json"] as const).flatMap(filename => (["local", "ssh", "sandbox"] as const).map(target => ({ filename, target }))))("uses the $filename close handoff for $target when primary token file is absent", async ({ target, filename }) => {
  const { home, store } = await fixture(target, filename);
  await writeFile(join(home, "auth-refresh.json"), '{"synthetic":"refresh"}', { mode: 0o600 });
  expect(await store.read()).toBe('{"synthetic":"refresh"}');
  await store.remove();
  await expect(store.read()).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["local", "ssh", "sandbox"] as const)("reads and removes antigravity acp_token.json on %s targets", async target => {
  const { home, store } = await fixture(target, "acp_token.json");
  await writeFile(join(home, "acp_token.json"), '{"refresh_token":"synthetic"}', { mode: 0o600 });
  expect(await store.read()).toBe('{"refresh_token":"synthetic"}');
  await store.remove();
  await expect(store.read()).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["local", "ssh", "sandbox"] as const)("rejects unsafe %s files without falling back to another credential", async target => {
  const { home, store } = await fixture(target, "auth.json");
  await writeFile(join(home, "auth-refresh.json"), "must-not-read", { mode: 0o600 });
  await writeFile(join(home, "auth.json"), "unsafe", { mode: 0o644 });
  await expect(store.read()).rejects.toThrow();
  await chmod(join(home, "auth.json"), 0o600);
  await writeFile(join(home, "auth.json"), "x".repeat(65_537));
  await expect(store.read()).rejects.toThrow();
  await rm(join(home, "auth.json"));
  await symlink(join(home, "auth-refresh.json"), join(home, "auth.json"));
  await expect(store.read()).rejects.toThrow();
});

it("rejects truncated remote replies and timeouts", async () => {
  const runner = { execute: vi.fn(async () => ({ exitCode: 0, stdout: "not-base64!", timedOut: false })) };
  const store = createNativeCredentialStore({ filename: "auth.json", localHome: "/unused", remoteHome: "/owned", runner: runner as never });
  await expect(store.read()).rejects.toThrow("export invalid");
  runner.execute.mockResolvedValue({ exitCode: 0, stdout: "", timedOut: true });
  await expect(store.read()).rejects.toThrow("export unavailable");
});

const targets = ["local", "ssh", "sandbox"] as const, names = ["auth.json", "auth-refresh.json", "auth-refresh.json.tmp"];
async function outsideFixture(root: string) {
  const outside = join(root, "outside");
  await mkdir(outside);
  for (const name of names) await writeFile(join(outside, name), "outside-synthetic", { mode: 0o600 });
  return outside;
}
async function expectOutsideIntact(outside: string) {
  for (const name of names) expect(await readFile(join(outside, name), "utf8")).toBe("outside-synthetic");
}
function armSwap(home: string, away: string, target: string) {
  swap.armed = { home, away, target };
  Object.assign(process.env, { SWAP_HOME: home, SWAP_AWAY: away, SWAP_TARGET: target });
}

it.each(targets)("removes every %s credential file and treats missing files as removed", async target => {
  const { home, store } = await fixture(target);
  for (const name of names) await writeFile(join(home, name), "synthetic", { mode: 0o600 });
  await store.remove();
  for (const name of names) expect(existsSync(join(home, name))).toBe(false);
  await expect(store.remove()).resolves.toBeUndefined();
  await rm(home, { recursive: true });
  await expect(store.remove()).resolves.toBeUndefined();
});

it.each(targets)("removes a final-component %s symlink without touching its target", async target => {
  const { root, home, store } = await fixture(target), outside = await outsideFixture(root);
  for (const name of names) await symlink(join(outside, name), join(home, name));
  await store.remove();
  for (const name of names) await expect(lstat(join(home, name))).rejects.toMatchObject({ code: "ENOENT" });
  await expectOutsideIntact(outside);
});

it.each(targets)("fails closed when a %s home ancestor is a symlink", async target => {
  const { root, home, store } = await fixture(target), outside = await outsideFixture(root), away = join(root, "away");
  await writeFile(join(home, "auth.json"), "original-synthetic", { mode: 0o600 });
  await rename(home, away); await symlink(outside, home);
  await expect(store.read()).rejects.toThrow();
  await expect(store.remove()).rejects.toThrow("Native credential cleanup failed");
  await expectOutsideIntact(outside);
  expect(await readFile(join(away, "auth.json"), "utf8")).toBe("original-synthetic");
});

it.each(targets)("stays in the opened %s home when an ancestor is replaced mid-walk", async target => {
  const { root, home, store } = await fixture(target), outside = await outsideFixture(root), away = join(root, "away");
  await writeFile(join(home, "auth.json"), "original-synthetic", { mode: 0o600 });
  process.env.NODE_OPTIONS = `${nodeOptions ?? ""} --require ${join(root, "swap-hook.cjs")}`.trim();
  await writeFile(join(root, "swap-hook.cjs"), CHILD_SWAP_HOOK);

  armSwap(home, away, outside);
  expect(await store.read()).toBe("original-synthetic");
  expect((await lstat(home)).isSymbolicLink()).toBe(true);

  await rm(home); await rename(away, home);
  armSwap(home, away, outside);
  await store.remove();
  expect((await lstat(home)).isSymbolicLink()).toBe(true);
  await expect(lstat(join(away, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expectOutsideIntact(outside);
});

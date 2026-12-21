import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ verify: vi.fn(), launch: vi.fn(), close: vi.fn() }));
vi.mock("./antigravity-installation.js", () => ({
  antigravityNativeDistributionSpec: () => ({ fixedArguments: ["acp"], expectedClosureSha256: "pinned" }),
}));
vi.mock("./installation-integrity.js", () => ({ verifyNativeAcpxInstallation: native.verify }));
import { antigravityQuotaSnapshot, createAntigravityQuotaReader, geminiRefusalRetrySeconds } from "./antigravity-quota.js";

const observed = "2026-12-14T06:00:00.000Z";
const result = (...buckets: unknown[]) => ({
  status: "SUCCESS", num_turns: 0, email: "private@example.test", command: {
    name: "usage", data: { groups: [{ name: "private", buckets }] },
  },
});
const weekly = { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.75 };
const report = result(weekly);

describe("Antigravity usage JSON", () => {
  it("uses the earliest future exhausted Gemini reset and caps it at one week", () => {
    const now = Date.parse(observed);
    const snapshot = antigravityQuotaSnapshot(result(
      { ...weekly, remaining_fraction: 0.001, reset_time: "2027-01-01T00:00:00Z" },
      { id: "gemini-5h", window: "5h", reset_in_seconds: 120 },
    ), observed)!;
    expect(geminiRefusalRetrySeconds(snapshot, now)).toBe(7 * 86400);
    snapshot.limitReached = { windowId: "google.gemini-5h", reason: "exhausted", resetsAt: null };
    expect(geminiRefusalRetrySeconds(snapshot, now)).toBe(120);
    expect(geminiRefusalRetrySeconds(snapshot, now + 120_000)).toBe(7 * 86400);
    expect(geminiRefusalRetrySeconds(snapshot, Date.parse("2027-01-01T00:00:00Z"))).toBeUndefined();
  });

  it("keeps both groups and periods separate, preserving true zero and missing resets", () => {
    const value = result({ ...weekly, reset_time: "2026-12-17T06:00:00Z" },
      { id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_in_seconds: 120 });
    value.command.data.groups.push({ name: "untrusted", buckets: [
      { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
      { id: "3p-weekly", window: "weekly", remaining_amount: 0 },
    ] });
    const snapshot = antigravityQuotaSnapshot(value, observed);
    expect(snapshot).toMatchObject({ provider: "google", observedAt: observed, windows: [
      { id: "google.gemini-weekly", observedAt: observed, windowMinutes: 10080, usedPercent: 25, resetsAt: "2026-12-17T06:00:00.000Z" },
      { id: "google.gemini-5h", windowMinutes: 300, usedPercent: 100, resetsAt: "2026-12-14T06:02:00.000Z" },
      { id: "google.3p-5h", windowMinutes: 300, usedPercent: 0, resetsAt: null },
      { id: "google.3p-weekly", usedPercent: null, remainingAmount: 0, resetsAt: null },
    ] });
    expect(JSON.stringify(snapshot)).not.toMatch(/private|untrusted|example\.test/);
  });

  it("does not invent a percentage or a count when a limit is disabled or absent", () => {
    const value = result({ ...weekly, disabled: true, remaining_amount: 0 }, { id: "3p-5h", window: "5h" });
    expect(antigravityQuotaSnapshot(value, observed)?.windows).toMatchObject([
      { usedPercent: null, remainingAmount: null, disabled: true },
      { usedPercent: null, remainingAmount: null, disabled: false },
    ]);
  });

  it.each([
    null, [], {}, { ...report, status: "FAILED" }, { ...report, num_turns: 1 }, result(),
    { ...report, command: { ...report.command, name: "prompt" } }, result(weekly, weekly),
    result({ ...weekly, id: "person@example.test" }), result({ ...weekly, window: "5h" }),
    result({ ...weekly, remaining_fraction: 1.1 }), result({ ...weekly, remaining_fraction: -0.2 }),
    result({ ...weekly, remaining_fraction: "0" }), result({ ...weekly, remaining_fraction: NaN }),
    result({ ...weekly, disabled: "yes" }), result({ ...weekly, remaining_amount: -1 }),
    result({ ...weekly, remaining_amount: Number.MAX_SAFE_INTEGER + 1 }),
  ])("rejects unknown formats, ambiguous windows and invalid values (%#)", value => {
    expect(antigravityQuotaSnapshot(value, observed)).toBeNull();
  });
});

const roots: string[] = [];
const readers: ReturnType<typeof createAntigravityQuotaReader>[] = [];
afterEach(async () => {
  await Promise.all(readers.splice(0).map(reader => reader.close()));
  await Promise.all(roots.splice(0).map(root => rm(root, { force: true, recursive: true })));
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

async function fixture(script = `process.stdout.write(${JSON.stringify(JSON.stringify(report))})`) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "paperclip-agy-usage-")));
  roots.push(home);
  await mkdir(join(home, "antigravity-cli"), { mode: 0o700 });
  native.verify.mockResolvedValue({ openCommand: async () => ({ spawn: native.launch, close: native.close }) });
  native.launch.mockImplementation((_args, options) => spawn(process.execPath, ["-e", script], options));
  const lifetime = Promise.withResolvers<void>();
  const reader = createAntigravityQuotaReader(home, lifetime.promise);
  readers.push(reader);
  return { reader, home, lifetime, signal: new AbortController().signal };
}

describe("owner-initiated quota reads on a live Google session", () => {
  it("coalesces only within a session, retains the measured time and runs only the fixed verified command", async () => {
    const { reader, home, signal } = await fixture(`
      const fs = require('node:fs');
      if (fs.realpathSync(process.env.HOME + '/.gemini') !== process.env.GEMINI_HOME) process.exit(2);
      process.stdout.write(${JSON.stringify(JSON.stringify(report))});
    `);
    vi.stubEnv("GEMINI_API_KEY", "ambient-credential");
    vi.stubEnv("PAPERCLIP_API_KEY", "ambient-credential");
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(observed));
    expect(native.launch).not.toHaveBeenCalled();
    const [one, two] = await Promise.all([reader.read(signal), reader.read(signal)]);
    expect(one?.windows[0]?.usedPercent).toBe(25);
    expect(two).toEqual(one);
    expect(native.verify).toHaveBeenCalledExactlyOnceWith({
      expectedClosureSha256: "pinned", fixedArguments: ["usage", "--json"],
    });
    expect(native.launch).toHaveBeenCalledExactlyOnceWith([], expect.objectContaining({
      env: expect.objectContaining({ GEMINI_HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "1" }),
    }));
    expect(JSON.stringify(native.launch.mock.calls)).not.toContain("ambient-credential");
    expect(native.close).toHaveBeenCalledOnce();
    expect(await readdir(join(home, "tmp"))).toEqual([]);
    now.mockReturnValue(Date.parse(observed) + 299_999);
    expect(await reader.read(signal)).toEqual(one);
    expect(native.launch).toHaveBeenCalledOnce();
    const other = await fixture();
    await other.reader.read(signal);
    expect(native.launch).toHaveBeenCalledTimes(2);
    now.mockReturnValue(Date.parse(observed) + 300_000);
    await reader.read(signal);
    expect(native.launch).toHaveBeenCalledTimes(3);
    await reader.close();
    expect(await reader.read(signal)).toBeNull();
  });

  it("honours a provider delay longer than the local cache", async () => {
    const { reader, signal } = await fixture("process.stderr.write('429 Retry-After: 600'); process.exitCode = 1");
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(observed));
    expect(await reader.read(signal)).toBeNull();
    now.mockReturnValue(Date.parse(observed) + 599_999);
    expect(await reader.read(signal)).toBeNull();
    expect(native.launch).toHaveBeenCalledOnce();
    now.mockReturnValue(Date.parse(observed) + 600_000);
    await reader.read(signal);
    expect(native.launch).toHaveBeenCalledTimes(2);
  });

  it("stops for the lifetime of the session after an authentication failure", async () => {
    const { reader, signal } = await fixture("process.stderr.write('Please sign in to view account usage. private'); process.exitCode = 1");
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(observed));
    expect(await reader.read(signal)).toBeNull();
    now.mockReturnValue(Date.parse(observed) + 86_400_000);
    expect(await reader.read(signal)).toBeNull();
    expect(native.launch).toHaveBeenCalledOnce();
  });

  it.each(["process.stdout.write('private')", "process.stdout.write('x'.repeat(65537))",
    "process.stderr.write('x'.repeat(65537))", "process.exitCode = 1"])("discards broken or oversized CLI output (%#)", async script => {
    const { reader, signal } = await fixture(script);
    expect(await reader.read(signal)).toBeNull();
    expect(native.close).toHaveBeenCalledOnce();
  });

  it("cancels in-flight reads on exit and waits for CLI shutdown before returning the home", async () => {
    const { reader, signal, lifetime, home } = await fixture("setInterval(() => {}, 1000)");
    const pending = reader.read(signal);
    await vi.waitFor(() => expect(native.launch).toHaveBeenCalledOnce());
    lifetime.resolve();
    await reader.close();
    expect(await pending).toBeNull();
    expect(native.close).toHaveBeenCalledOnce();
    expect(await readdir(join(home, "tmp"))).toEqual([]);
    expect(await reader.read(signal)).toBeNull();
    expect(native.launch).toHaveBeenCalledOnce();
  });

  it("refuses absent, cancelled and redirected credentials before launching", async () => {
    const { reader, signal, home } = await fixture();
    expect(await createAntigravityQuotaReader(undefined, new Promise(() => {})).read(signal)).toBeNull();
    expect(await reader.read(AbortSignal.abort())).toBeNull();
    await rm(join(home, "antigravity-cli"), { recursive: true });
    await symlink(home, join(home, "antigravity-cli"));
    expect(await reader.read(signal)).toBeNull();
    expect(native.launch).not.toHaveBeenCalled();
  });
});

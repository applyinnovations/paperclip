import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT } from "./remote-runner-recovery-diagnostics.js";
import { createRemoteRunnerProcessLauncher } from "./native-session-executor.js";
import { readRemoteRunnerMonitor, REMOTE_RUNNER_MONITOR_SCRIPT } from "./remote-runner-monitor.js";

it("uses at most four monitor execs per active minute and rechecks identity after each sleep", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-monitor-"));
  const marker = join(root, "identity");
  const ok = { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
  let identity = "";
  let probes = 0;
  let stopped = false;
  const windows: { duration: number; timeoutMs: number; sleeps: number[]; checks: number }[] = [];
  const execute = async ({ args = [], timeoutMs }: { args?: string[]; timeoutMs: number }) => {
    switch (args[2]) {
      case "paperclip-runner-launch":
        identity = `${args[4]}\n4321\n2026-09-06T00:00:00.000Z\nrunner-remote\n`;
        await writeFile(marker, identity);
        return ok;
      case "paperclip-runner-process-identity":
        return { ...ok, stdout: identity };
      case "paperclip-runner-monitor": {
        if (stopped) return { ...ok, exitCode: 45 };
        probes++;
        // Run the actual shell loop. Substitute the live process and advance
        // the controller clock by the sum of the requested local sleeps.
        const script = 'node() { echo check; }; sleep() { echo "$1"; }; ' + args[1];
        const events = execFileSync("sh", ["-c", script, ...args.slice(2)], {
          encoding: "utf8", timeout: 2_000,
        }).trim().split("\n");
        const sleeps = events.filter(event => event !== "check").map(Number);
        const duration = Math.round(sleeps.reduce((sum, seconds) => sum + seconds, 0) * 1000);
        windows.push({ duration, timeoutMs, sleeps, checks: events.filter(event => event === "check").length });
        await new Promise(resolve => setTimeout(resolve, duration));
        return ok;
      }
      default:
        return { ...ok, exitCode: 1 };
    }
  };
  try {
    vi.useFakeTimers();
    const handle = createRemoteRunnerProcessLauncher({
      target: { kind: "remote", transport: "sandbox", environmentId: "environment", leaseId: "lease", remoteCwd: root },
      runner: { execute } as never, remoteBinary: "/runtime/runnerd", processIdentityPath: marker,
      stateDirectory: root, diagnosticsDirectory: root, runnerInstanceId: "runner-remote",
    })({ command: "/runtime/runnerd", args: [], cwd: root, environment: {} });
    await vi.waitFor(() => expect(probes).toBeGreaterThan(0));
    await vi.advanceTimersByTimeAsync(60_000);
    stopped = true;
    await vi.advanceTimersByTimeAsync(26_000);
    await handle.completion;
    expect(probes).toBeGreaterThanOrEqual(3);
    expect(probes).toBeLessThanOrEqual(4);
    expect(windows).toHaveLength(probes);
    for (const { duration, timeoutMs, sleeps, checks } of windows) {
      expect(checks).toBe(sleeps.length + 1);
      expect(sleeps.every(seconds => seconds > 0 && seconds <= 1)).toBe(true);
      expect(duration).toBeGreaterThanOrEqual(19_000);
      expect(duration).toBeLessThanOrEqual(21_000);
      expect(timeoutMs).toBeGreaterThan(duration);
    }
  } finally {
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  ["missing marker", 'rm identity', 41],
  ["symlink", 'mv identity saved && ln -s saved identity', 42],
  ["truncated marker", ': > identity', 43],
  ["wrong nonce", 'sed s/nonce/changed/ identity > new && mv new identity', 44],
  ["missing fingerprint", 'rm stat', 46],
  ["recycled PID", 'echo abcd-5678 > boot', 47],
  ["wrong runner", 'echo unrelated > cmdline', 48],
] as const)("rejects a %s during a monitor window with the original status", async (_, change, status) => {
  const root = await mkdtemp(join(tmpdir(), "runner-monitor-"));
  try {
    await writeFile(join(root, "identity"), `nonce\n${process.pid}\nstarted\nrunner-test\n`);
    await writeFile(join(root, "stat"), `${process.pid} (runner) ${["S", ...Array(18).fill("0"), 100].join(" ")}\n`);
    await writeFile(join(root, "boot"), "abcd-1234\n");
    await writeFile(join(root, "cmdline"), "runner\0--runner-id\0runner-test\0");
    const script = REMOTE_RUNNER_MONITOR_SCRIPT
      .replaceAll('"/proc/" + pid + "/cmdline"', '"cmdline"')
      .replaceAll('"/proc/" + pid + "/stat"', '"stat"')
      .replaceAll('"/proc/sys/kernel/random/boot_id"', '"boot"');
    const result = spawnSync("sh", [
      "-c", `sleep() { echo checked; ${change}; }; ${script}`, "paperclip-runner-monitor",
      "identity", "nonce", "runner-test", String(process.pid), "linux:abcd-1234:100",
    ], { cwd: root, encoding: "utf8", timeout: 2_000 });
    expect(result.stdout).toBe("checked\n");
    expect(result.status, result.stderr).toBe(status);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("retries with a single check when a full monitor window no longer fits", async () => {
  vi.useFakeTimers();
  const ok = { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
  const execute = vi.fn(async ({ timeoutMs }: { timeoutMs: number; args: string[] }) => {
    if (timeoutMs === 25_000) {
      await new Promise(resolve => setTimeout(resolve, timeoutMs));
      return { ...ok, timedOut: true };
    }
    return ok;
  });
  try {
    const result = readRemoteRunnerMonitor({ execute } as never, "/identity", "nonce", "runner-test", 4321);
    await vi.advanceTimersByTimeAsync(25_250);
    expect(await result).toEqual(ok);
    expect(execute.mock.calls.map(([request]) => [request.timeoutMs, request.args[1]])).toEqual([
      [25_000, REMOTE_RUNNER_MONITOR_SCRIPT],
      [4_750, REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT],
    ]);
  } finally {
    vi.useRealTimers();
  }
});

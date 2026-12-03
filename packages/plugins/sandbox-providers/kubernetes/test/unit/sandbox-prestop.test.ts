import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildSandboxCrManifest } from "../../src/sandbox-cr-builder.js";
import { SANDBOX_KEEPER_COMMAND, SANDBOX_PRESTOP_SCRIPT } from "../../src/sandbox-prestop.js";

// APP-2708: when a Sandbox pod is deleted mid-run, its preStop hook stops the
// run (so the host starts its workspace export) and must leave tini, the
// `sleep infinity` keeper and later execs alone. The script runs here against a
// fake /proc and a `kill` stub that records its arguments.
const run = promisify(execFile);

let root: string;
let proc: string;
let killLog: string;
let killStub: string;

async function addProcess(pid: number, ppid: number): Promise<void> {
  await fs.mkdir(path.join(proc, String(pid)), { recursive: true });
  await fs.writeFile(path.join(proc, String(pid), "status"), `Name:\tx\nState:\tS\nPPid:\t${ppid}\n`);
}

async function runPreStop(): Promise<{ stderr: string; kills: string[] }> {
  const { stderr } = await run("/bin/sh", ["-c", SANDBOX_PRESTOP_SCRIPT], {
    env: { PATH: process.env.PATH, PROC_ROOT: proc, KILL: killStub, PRESTOP_NO_HOLD: "1" },
    timeout: 4_000,
  });
  const kills = (await fs.readFile(killLog, "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { stderr, kills };
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "prestop-"));
  proc = path.join(root, "proc");
  killLog = path.join(root, "kills.log");
  killStub = path.join(root, "kill-stub.sh");
  // The stub logs the signal and pids, and a TERM "kills" them by removing
  // their /proc entries, as a run that handles SIGTERM would exit.
  await fs.writeFile(
    killStub,
    `#!/bin/sh\necho "$*" >> ${JSON.stringify(killLog)}\nsig=$1; shift\n` +
      `[ "$sig" = -TERM ] && for pid in "$@"; do rm -rf ${JSON.stringify(proc)}/"$pid"; done\nexit 0\n`,
    { mode: 0o755 },
  );
  await addProcess(1, 0); // tini
});

afterEach(async () => {
  for (const child of spawned) child.kill("SIGKILL");
  spawned.length = 0;
  await fs.rm(root, { recursive: true, force: true });
});

const spawned: ChildProcess[] = [];
const hasProc = existsSync("/proc/self/status");

function spawnTracked(command: string): number {
  const child = spawn("/bin/sh", ["-c", command], { stdio: "ignore" });
  spawned.push(child);
  return child.pid!;
}

function readProc(pid: number, file: string): string | null {
  try {
    return readFileSync(`/proc/${pid}/${file}`, "utf8");
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  const state = readProc(pid, "status")?.match(/^State:\s+(\S)/m)?.[1];
  return state !== undefined && state !== "Z";
}

function childrenOf(pid: number): number[] {
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .map(Number)
    .filter((entry) => readProc(entry, "status")?.match(/^PPid:\s+(\d+)/m)?.[1] === String(pid));
}

async function waitFor(check: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("Sandbox preStop hook", () => {
  it("is valid POSIX sh and is what the Sandbox pod runs before SIGTERM", async () => {
    await run("/bin/sh", ["-n", "-c", SANDBOX_PRESTOP_SCRIPT]);
    const manifest = buildSandboxCrManifest({
      namespace: "ns", sandboxName: "pc-x", adapterType: "claude_local", image: "img:1",
      envSecretName: "pc-x-env", serviceAccountName: "sa", labels: {}, resources: {},
      terminationGraceSec: 120,
    }) as { spec: { podTemplate: { spec: { terminationGracePeriodSeconds: number; containers: Array<{ lifecycle?: { preStop?: { exec?: { command?: string[] } } } }> } } } };
    const podSpec = manifest.spec.podTemplate.spec;
    expect(podSpec.terminationGracePeriodSeconds).toBe(120);
    expect(podSpec.containers[0]?.lifecycle?.preStop?.exec?.command?.at(-1)).toBe(SANDBOX_PRESTOP_SCRIPT);
  });

  it("returns at once without signalling anything when no run is in progress", async () => {
    await addProcess(7, 1); // the keeper: sh -c "exec sleep infinity" is one process
    const { kills, stderr } = await runPreStop();
    expect(kills).toEqual([]);
    expect(stderr).toBe("");
  });

  it("stops the run's processes and orphans, never tini or the keeper", async () => {
    await addProcess(7, 1); // the keeper
    await addProcess(20, 0); // the agent exec (execs have PPid 0 in the pod)
    await addProcess(21, 20); // the agent CLI
    await addProcess(40, 1); // an orphan the run left behind, reparented to tini
    const { kills, stderr } = await runPreStop();
    expect(kills).toHaveLength(1);
    const [signal, ...pids] = kills[0]!.split(" ");
    expect(signal).toBe("-TERM");
    expect(pids.sort()).toEqual(["20", "21", "40"]);
    expect(stderr).toContain("export its workspace");
  });

  // Pods created before the keeper used `exec` run `sh -c "sleep infinity"`.
  // dash on Ubuntu 22.04 keeps that shell and forks sleep; TERM to the sleep
  // ends the shell, tini and the container before the host can export.
  describe("with a shell that forks the keeper's sleep (Ubuntu 22.04 dash)", () => {
    beforeEach(async () => {
      await addProcess(7, 1); // sh -c "sleep infinity"
      await addProcess(8, 7); // its sleep child
    });

    it("treats the pod as idle", async () => {
      const { kills, stderr } = await runPreStop();
      expect(kills).toEqual([]);
      expect(stderr).toBe("");
    });

    it("stops the run but never the keeper shell or its sleep", async () => {
      await addProcess(20, 0); // the agent exec
      await addProcess(21, 20); // the agent CLI
      await addProcess(22, 21); // a tool the agent started
      await addProcess(40, 1); // an orphan the run left behind
      const { kills } = await runPreStop();
      expect(kills).toHaveLength(1);
      const [signal, ...pids] = kills[0]!.split(" ");
      expect(signal).toBe("-TERM");
      expect(pids.sort()).toEqual(["20", "21", "22", "40"]);
    });
  });

  describe.skipIf(!hasProc)("against real processes", () => {
    it("the keeper command is a single sleep process, with no shell left to fork it", async () => {
      const keeper = spawnTracked(SANDBOX_KEEPER_COMMAND);
      await waitFor(() => readProc(keeper, "comm")?.trim() === "sleep");
      expect(childrenOf(keeper)).toEqual([]);
    });

    it("stopping the run leaves a forked keeper shell and its sleep running", async () => {
      // `; :` forces the shell to fork sleep on every /bin/sh, as Ubuntu
      // 22.04's dash does for a bare `sleep infinity`.
      const keeperShell = spawnTracked("sleep 300; :");
      await waitFor(() => childrenOf(keeperShell).length === 1);
      const [keeperSleep] = childrenOf(keeperShell);
      const agent = spawnTracked("exec sleep 300");
      await waitFor(() => readProc(agent, "comm")?.trim() === "sleep");

      // The pod's PID namespace, mapped onto these real pids.
      await addProcess(1, 0);
      await addProcess(keeperShell, 1);
      await addProcess(keeperSleep!, keeperShell);
      await addProcess(agent, 0);
      // Real signals; the fake /proc entry goes with the process.
      await fs.writeFile(
        killStub,
        `#!/bin/sh\necho "$*" >> ${JSON.stringify(killLog)}\nkill "$@"\nshift\n` +
          `for pid in "$@"; do rm -rf ${JSON.stringify(proc)}/"$pid"; done\nexit 0\n`,
        { mode: 0o755 },
      );

      const { kills } = await runPreStop();
      expect(kills).toEqual([`-TERM ${agent}`]);
      await waitFor(() => !isAlive(agent));
      // Give a shell whose sleep had been killed time to exit.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(isAlive(keeperShell)).toBe(true);
      expect(isAlive(keeperSleep!)).toBe(true);
    });
  });
});

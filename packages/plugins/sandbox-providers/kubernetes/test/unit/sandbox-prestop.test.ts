import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildSandboxCrManifest } from "../../src/sandbox-cr-builder.js";
import { SANDBOX_PRESTOP_SCRIPT } from "../../src/sandbox-prestop.js";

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
  await addProcess(7, 1); // sh -c "sleep infinity" (the keeper)
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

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
    const { kills, stderr } = await runPreStop();
    expect(kills).toEqual([]);
    expect(stderr).toBe("");
  });

  it("stops the run's processes and orphans, never tini or the keeper", async () => {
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
});

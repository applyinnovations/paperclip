import { randomBytes } from "node:crypto";
import path from "node:path";
import type { CommandManagedRuntimeRunner } from "./command-managed-runtime.js";
import { shellCommandArgs } from "./sandbox-shell.js";
import { shellQuote } from "./ssh.js";

// Process control for a sandbox CLI run wrapped by the run-log tail
// (`sandbox-run-log-stream.ts`). The sandbox runner has no cancel, so stopping
// the CLI is a separate in-sandbox exec. Every process the wrapped CLI starts
// inherits a per-run marker variable, so the host can find and stop the CLI's
// background children (a `run_in_background` poll loop, a `sleep`) even when
// they left the CLI's process group.

export const SANDBOX_RUN_PROCESS_MARKER_ENV = "PAPERCLIP_RUN_PROCESS_MARKER";

export type SandboxRunProcessSignal = "TERM" | "KILL";

export type ProcessControlFailure =
  | { kind: "proc_unavailable"; os: string }
  | { kind: "exec_failed"; exitCode: number | null }
  | { kind: "timed_out" | "invalid_output" };

type ReportFailure = (failure: ProcessControlFailure) => void;

export interface SandboxRunProcessControl {
  /**
   * The shell-quoted CLI invocation for the tail wrapper. A small `sh -c` stub
   * records its own pid and then execs the CLI, so the pid file names the CLI
   * process itself while stdin stays the foreground stdin. The marker
   * variable is inherited by every child.
   */
  wrapInvocation(command: string, args: string[]): string;
  /**
   * Send `signal` to the wrapped CLI and to every process carrying its run
   * marker. Resolves true when the exec ran.
   */
  signalProcess(signal: SandboxRunProcessSignal, reportFailure?: ReportFailure): Promise<boolean>;
  /**
   * Count the live processes carrying the run marker (the CLI and its
   * children). Null when it cannot be told.
   */
  countMarkedProcesses(reportFailure?: ReportFailure): Promise<number | null>;
  /** False once the tail loop degraded and stopped delivering live output. */
  isStreaming(): boolean;
}

export interface SandboxRunProcessControlOptions {
  runner: CommandManagedRuntimeRunner;
  shellCommand: string;
  remoteCwd: string;
  logsDir: string;
  baseName: string;
  env: Record<string, string>;
  timeoutMs: number;
  isStreaming: () => boolean;
}

// Signals the wrapped CLI (by its pid file) and every process whose environment
// carries the run marker. The marker scan reads `/proc/<pid>/environ`; where
// `/proc` is missing, snapshot the tree before signaling the CLI. Its wrapper and
// sibling log pipes must stay alive to collect the result.
export function buildSandboxRunSignalScript(
  signal: SandboxRunProcessSignal,
  pidFile: string,
  processMarker: string,
): string {
  const needle = `${SANDBOX_RUN_PROCESS_MARKER_ENV}=${processMarker}`;
  return [
    `pid_file=${shellQuote(pidFile)}`,
    `needle=${shellQuote(needle)}`,
    `if [ ! -d /proc/self ]; then`,
    `  cli_pid=$(cat "$pid_file") || exit 1`,
    `  case "$cli_pid" in ""|*[!0-9]*|0*|1) exit 1 ;; esac`,
    `  status=0`,
    `  tree=$(ps -ax -o pid=,ppid= 2>/dev/null || ps -e -o pid=,ppid=) || status=1`,
    `  children=$(printf '%s\\n' "$tree" | awk -v root="$cli_pid" '`,
    `    $1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ { parent[$1] = $2 }`,
    `    END {`,
    `      for (pid in parent) {`,
    `        p = pid`,
    `        while (p in parent && p > 1 && seen[p] != pid) {`,
    `          seen[p] = pid`,
    `          if (parent[p] == root) { print pid; break }`,
    `          p = parent[p]`,
    `        }`,
    `      }`,
    `    }') || status=1`,
    `  for pid in $children "$cli_pid"; do`,
    `    kill -s ${signal} "$pid" 2>/dev/null || :`,
    `  done`,
    `  exit "$status"`,
    `fi`,
    `if [ -s "$pid_file" ]; then kill -s ${signal} "$(cat "$pid_file")" 2>/dev/null; fi`,
    `for proc_dir in /proc/[0-9]*; do`,
    `  [ -r "$proc_dir/environ" ] || continue`,
    `  if tr '\\000' '\\n' < "$proc_dir/environ" 2>/dev/null | grep -qxF -- "$needle"; then`,
    `    kill -s ${signal} "\${proc_dir#/proc/}" 2>/dev/null`,
    `  fi`,
    `done`,
    `exit 0`,
  ].join("\n");
}

// Prints how many live processes carry the run marker. Zombies expose an empty
// environ, so a killed but unreaped process is not counted. Exits 3 when
// `/proc` is unavailable, because then the count is unknown.
export function buildSandboxRunCountScript(processMarker: string): string {
  const needle = `${SANDBOX_RUN_PROCESS_MARKER_ENV}=${processMarker}`;
  return [
    `needle=${shellQuote(needle)}`,
    `[ -d /proc/self ] || { uname -s; exit 3; }`,
    `count=0`,
    `for proc_dir in /proc/[0-9]*; do`,
    `  [ -r "$proc_dir/environ" ] || continue`,
    `  if tr '\\000' '\\n' < "$proc_dir/environ" 2>/dev/null | grep -qxF -- "$needle"; then`,
    `    count=$((count + 1))`,
    `  fi`,
    `done`,
    `printf '%s\\n' "$count"`,
  ].join("\n");
}

export function createSandboxRunProcessControl(
  options: SandboxRunProcessControlOptions,
): SandboxRunProcessControl {
  const pidFile = path.posix.join(options.logsDir, `${options.baseName}-pid`);
  const processMarker = randomBytes(16).toString("hex");

  const exec = (script: string) =>
    options.runner.execute({
      command: options.shellCommand,
      args: shellCommandArgs(script),
      cwd: options.remoteCwd,
      env: options.env,
      timeoutMs: options.timeoutMs,
    });

  return {
    wrapInvocation(command, args) {
      const invocation = [
        "sh",
        "-c",
        'printf \'%s\' "$$" > "$0"; exec "$@"',
        pidFile,
        command,
        ...args,
      ]
        .map(shellQuote)
        .join(" ");
      // Clear a pid file left by an earlier run with the same base name.
      return `rm -f ${shellQuote(pidFile)}; ${SANDBOX_RUN_PROCESS_MARKER_ENV}=${processMarker} ${invocation}`;
    },
    async signalProcess(signal, reportFailure) {
      const result = await exec(buildSandboxRunSignalScript(signal, pidFile, processMarker));
      if (!result.timedOut && result.exitCode === 0) return true;
      reportFailure?.(result.timedOut ? { kind: "timed_out" } : { kind: "exec_failed", exitCode: result.exitCode });
      return false;
    },
    async countMarkedProcesses(reportFailure) {
      const { timedOut, exitCode, stdout } = await exec(buildSandboxRunCountScript(processMarker));
      const value = stdout.trim();
      if (timedOut) reportFailure?.({ kind: "timed_out" });
      else if (exitCode === 3) reportFailure?.({ kind: "proc_unavailable", os: /^[A-Za-z0-9_-]{1,32}$/.test(value) ? value : "this host" });
      else if (exitCode !== 0) reportFailure?.({ kind: "exec_failed", exitCode });
      else if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) reportFailure?.({ kind: "invalid_output" });
      else return Number(value);
      return null;
    },
    isStreaming() {
      return options.isStreaming();
    },
  };
}

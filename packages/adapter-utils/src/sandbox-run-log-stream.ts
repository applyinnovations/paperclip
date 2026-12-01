import { randomBytes } from "node:crypto";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { CommandManagedRuntimeRunner } from "./command-managed-runtime.js";
import { preferredShellForSandbox, shellCommandArgs } from "./sandbox-shell.js";
import { shellQuote } from "./ssh.js";

// Sandbox providers execute commands through batch RPCs, so agent CLI output
// normally only reaches the host when the process exits. This module streams
// that output during the run instead: `wrapCommand` tees the CLI's
// stdout/stderr into log files under the bridge runtime directory inside the
// sandbox, and a host-side poll loop tails those files (byte offsets +
// base64 transport, mirroring the callback-bridge queue client) and emits
// incremental `onLog` chunks through the existing run-log pipeline.

const SANDBOX_EXEC_CHANNEL_ENV = "PAPERCLIP_SANDBOX_EXEC_CHANNEL";
const SANDBOX_EXEC_CHANNEL_BRIDGE = "bridge";

const DEFAULT_TAIL_POLL_INTERVAL_MS = 250;
const DEFAULT_TAIL_MAX_CHUNK_BYTES = 64 * 1024;
const DEFAULT_TAIL_TICK_TIMEOUT_MS = 15_000;
const DEFAULT_TAIL_MAX_CONSECUTIVE_FAILURES = 3;

const TAIL_MARKER_STDOUT = "__PAPERCLIP_RUN_LOG_STDOUT__";
const TAIL_MARKER_STDERR = "__PAPERCLIP_RUN_LOG_STDERR__";
const TAIL_MARKER_END = "__PAPERCLIP_RUN_LOG_END__";

// Every process the wrapped agent CLI starts inherits this variable, so the
// host can find and stop the CLI's background children (a `run_in_background`
// poll loop, a `sleep`) even when they left the CLI's process group.
export const SANDBOX_RUN_PROCESS_MARKER_ENV = "PAPERCLIP_RUN_PROCESS_MARKER";

export type SandboxRunProcessSignal = "TERM" | "KILL";

export type SandboxRunLogSink = (stream: "stdout" | "stderr", chunk: string) => Promise<void>;

export interface SandboxRunLogTailHandle {
  /**
   * Wrap the agent CLI invocation in a shell script that tees stdout/stderr
   * into tailable log files while preserving the original streams (the
   * provider result must keep the full stdout for adapter parsing) and the
   * original exit code.
   */
  wrapCommand(command: string, args: string[]): { command: string; args: string[] };
  /** Start the host-side poll loop that tails the log files via the runner. */
  start(onLog: SandboxRunLogSink): void;
  /**
   * Stop the poll loop and emit any bytes of the final batched output that
   * were not already streamed. Emitting the suffix past the streamed byte
   * offset both dedupes the final batch and guarantees full coverage when
   * the tail loop degraded mid-run.
   */
  finish(finalBatch: { stdout: string; stderr: string }): Promise<void>;
  /** Stop the poll loop without emitting anything further (error path). */
  abort(): Promise<void>;
  /**
   * Send `signal` to the wrapped CLI and to every process carrying its run
   * marker, through a separate sandbox exec. Resolves true when the exec ran.
   */
  signalProcess?(signal: SandboxRunProcessSignal): Promise<boolean>;
  /**
   * Count the live processes carrying the run marker (the CLI and its
   * children), through a separate sandbox exec. Null when it cannot be told.
   */
  countMarkedProcesses?(): Promise<number | null>;
  /** False once the tail loop degraded and stopped delivering live output. */
  isStreaming?(): boolean;
}

export interface SandboxRunLogTailFactory {
  create(): SandboxRunLogTailHandle;
}

export interface SandboxRunLogTailFactoryOptions {
  runner: CommandManagedRuntimeRunner;
  remoteCwd: string;
  /** Remote directory the log files live in (bridge queue `logs/` dir). */
  logsDir: string;
  shellCommand?: "bash" | "sh" | null;
  pollIntervalMs?: number | null;
  maxChunkBytesPerTick?: number | null;
  tickTimeoutMs?: number | null;
  maxConsecutiveFailures?: number | null;
}

function normalizePositiveInt(value: number | null | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : fallback;
}

interface TailStreamState {
  stream: "stdout" | "stderr";
  logFile: string;
  offset: number;
  decoder: StringDecoder;
}

function decodeBase64Section(lines: string[]): Buffer {
  const joined = lines.join("").replace(/\s+/g, "");
  if (joined.length === 0) return Buffer.alloc(0);
  return Buffer.from(joined, "base64");
}

// Signals the wrapped CLI (by its pid file) and every process whose environment
// carries the run marker. The marker scan reads `/proc/<pid>/environ`; where
// `/proc` is missing only the pid file is used.
function buildSignalScript(signal: SandboxRunProcessSignal, pidFile: string, processMarker: string): string {
  const needle = `${SANDBOX_RUN_PROCESS_MARKER_ENV}=${processMarker}`;
  return [
    `pid_file=${shellQuote(pidFile)}`,
    `needle=${shellQuote(needle)}`,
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
function buildCountScript(processMarker: string): string {
  const needle = `${SANDBOX_RUN_PROCESS_MARKER_ENV}=${processMarker}`;
  return [
    `needle=${shellQuote(needle)}`,
    `[ -d /proc/self ] || exit 3`,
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

export function createSandboxRunLogTailFactory(
  options: SandboxRunLogTailFactoryOptions,
): SandboxRunLogTailFactory {
  const shellCommand = preferredShellForSandbox(options.shellCommand);
  const pollIntervalMs = normalizePositiveInt(options.pollIntervalMs, DEFAULT_TAIL_POLL_INTERVAL_MS);
  const maxChunkBytes = normalizePositiveInt(options.maxChunkBytesPerTick, DEFAULT_TAIL_MAX_CHUNK_BYTES);
  const tickTimeoutMs = normalizePositiveInt(options.tickTimeoutMs, DEFAULT_TAIL_TICK_TIMEOUT_MS);
  const maxConsecutiveFailures = normalizePositiveInt(
    options.maxConsecutiveFailures,
    DEFAULT_TAIL_MAX_CONSECUTIVE_FAILURES,
  );

  let sequence = 0;

  function createHandle(): SandboxRunLogTailHandle {
    sequence += 1;
    const baseName = `run-${sequence}`;
    const stdoutLog = path.posix.join(options.logsDir, `${baseName}-stdout.log`);
    const stderrLog = path.posix.join(options.logsDir, `${baseName}-stderr.log`);
    const statusFile = path.posix.join(options.logsDir, `${baseName}-status`);
    const pidFile = path.posix.join(options.logsDir, `${baseName}-pid`);
    const processMarker = randomBytes(16).toString("hex");

    const streams: [TailStreamState, TailStreamState] = [
      { stream: "stdout", logFile: stdoutLog, offset: 0, decoder: new StringDecoder("utf8") },
      { stream: "stderr", logFile: stderrLog, offset: 0, decoder: new StringDecoder("utf8") },
    ];

    let sink: SandboxRunLogSink | null = null;
    let stopped = false;
    let degraded = false;
    let loopPromise: Promise<void> | null = null;
    let wakeSleep: (() => void) | null = null;

    function sleep(ms: number): Promise<void> {
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          wakeSleep = null;
          resolve();
        }, ms);
        wakeSleep = () => {
          clearTimeout(timer);
          wakeSleep = null;
          resolve();
        };
      });
    }

    function buildTickScript(): string {
      const lines: string[] = [`printf '%s\\n' ${shellQuote(TAIL_MARKER_STDOUT)}`];
      for (const state of streams) {
        if (state.stream === "stderr") {
          lines.push(`printf '%s\\n' ${shellQuote(TAIL_MARKER_STDERR)}`);
        }
        lines.push(
          `if [ -f ${shellQuote(state.logFile)} ]; then tail -c +${state.offset + 1} ${shellQuote(state.logFile)} | head -c ${maxChunkBytes} | base64; fi`,
        );
      }
      lines.push(`printf '%s\\n' ${shellQuote(TAIL_MARKER_END)}`);
      return lines.join("\n");
    }

    function parseTickOutput(stdout: string): { stdout: Buffer; stderr: Buffer } | null {
      const lines = stdout.split(/\r?\n/);
      const stdoutIndex = lines.indexOf(TAIL_MARKER_STDOUT);
      const stderrIndex = lines.indexOf(TAIL_MARKER_STDERR);
      const endIndex = lines.indexOf(TAIL_MARKER_END);
      if (stdoutIndex < 0 || stderrIndex < stdoutIndex || endIndex < stderrIndex) {
        return null;
      }
      return {
        stdout: decodeBase64Section(lines.slice(stdoutIndex + 1, stderrIndex)),
        stderr: decodeBase64Section(lines.slice(stderrIndex + 1, endIndex)),
      };
    }

    async function emitBytes(state: TailStreamState, bytes: Buffer): Promise<void> {
      if (bytes.length === 0) return;
      state.offset += bytes.length;
      const text = state.decoder.write(bytes);
      if (text.length > 0 && sink) {
        await sink(state.stream, text);
      }
    }

    async function tick(): Promise<void> {
      const result = await options.runner.execute({
        command: shellCommand,
        args: shellCommandArgs(buildTickScript()),
        cwd: options.remoteCwd,
        env: { [SANDBOX_EXEC_CHANNEL_ENV]: SANDBOX_EXEC_CHANNEL_BRIDGE },
        timeoutMs: tickTimeoutMs,
      });
      if (result.timedOut || (result.exitCode ?? 1) !== 0) {
        throw new Error(
          `Run log tail tick failed (exit ${result.exitCode ?? "null"}${result.timedOut ? ", timed out" : ""}).`,
        );
      }
      const sections = parseTickOutput(result.stdout);
      if (!sections) {
        throw new Error("Run log tail tick returned unparseable output.");
      }
      await emitBytes(streams[0], sections.stdout);
      await emitBytes(streams[1], sections.stderr);
    }

    async function loop(): Promise<void> {
      let consecutiveFailures = 0;
      while (!stopped) {
        await sleep(pollIntervalMs);
        if (stopped) break;
        try {
          await tick();
          consecutiveFailures = 0;
        } catch {
          consecutiveFailures += 1;
          if (consecutiveFailures >= maxConsecutiveFailures) {
            degraded = true;
            break;
          }
        }
      }
    }

    async function stopLoop(): Promise<void> {
      stopped = true;
      wakeSleep?.();
      if (loopPromise) {
        await loopPromise.catch(() => undefined);
        loopPromise = null;
      }
    }

    return {
      wrapCommand(command, args) {
        // A small `sh -c` stub records its own pid and then execs the CLI, so
        // the pid file names the CLI process itself while stdin stays the
        // foreground stdin. The marker variable is inherited by every child.
        const quotedInvocation = [
          `${SANDBOX_RUN_PROCESS_MARKER_ENV}=${processMarker}`,
          "sh",
          "-c",
          'printf \'%s\' "$$" > "$0"; exec "$@"',
          pidFile,
          command,
          ...args,
        ]
          .map((part, index) => (index === 0 ? part : shellQuote(part)))
          .join(" ");
        // Tee stdout/stderr into tailable log files while keeping both
        // streams flowing to the provider result. fd 3 carries the real
        // stdout out of the inner group so stderr can ride the inner pipe
        // into its own tee. The exit status survives the pipeline through
        // the status file.
        const script = [
          `out_log=${shellQuote(stdoutLog)}`,
          `err_log=${shellQuote(stderrLog)}`,
          `status_file=${shellQuote(statusFile)}`,
          `mkdir -p ${shellQuote(options.logsDir)}`,
          `: > "$out_log"`,
          `: > "$err_log"`,
          `rm -f "$status_file" ${shellQuote(pidFile)}`,
          `{`,
          `  { ${quotedInvocation} 3>&-; printf '%s' "$?" > "$status_file"; } 2>&1 1>&3 | tee -a "$err_log" >&2`,
          `} 3>&1 | tee -a "$out_log"`,
          `if [ -s "$status_file" ]; then exit "$(cat "$status_file")"; fi`,
          `exit 1`,
        ].join("\n");
        return { command: shellCommand, args: shellCommandArgs(script) };
      },
      start(onLog) {
        if (loopPromise || stopped) return;
        sink = onLog;
        loopPromise = loop();
      },
      async finish(finalBatch) {
        await stopLoop();
        if (!sink) return;
        for (const state of streams) {
          const finalBytes = Buffer.from(
            state.stream === "stdout" ? finalBatch.stdout : finalBatch.stderr,
            "utf8",
          );
          if (finalBytes.length > state.offset) {
            const text = state.decoder.write(finalBytes.subarray(state.offset));
            if (text.length > 0) {
              await sink(state.stream, text);
            }
          }
          const rest = state.decoder.end();
          if (rest.length > 0) {
            await sink(state.stream, rest);
          }
        }
        if (degraded) {
          await sink(
            "stderr",
            "[paperclip] Run log streaming degraded during the run; remaining output was delivered at completion.\n",
          );
        }
      },
      async abort() {
        await stopLoop();
      },
      async signalProcess(signal) {
        const result = await options.runner.execute({
          command: shellCommand,
          args: shellCommandArgs(buildSignalScript(signal, pidFile, processMarker)),
          cwd: options.remoteCwd,
          env: { [SANDBOX_EXEC_CHANNEL_ENV]: SANDBOX_EXEC_CHANNEL_BRIDGE },
          timeoutMs: tickTimeoutMs,
        });
        return !result.timedOut && result.exitCode === 0;
      },
      async countMarkedProcesses() {
        const result = await options.runner.execute({
          command: shellCommand,
          args: shellCommandArgs(buildCountScript(processMarker)),
          cwd: options.remoteCwd,
          env: { [SANDBOX_EXEC_CHANNEL_ENV]: SANDBOX_EXEC_CHANNEL_BRIDGE },
          timeoutMs: tickTimeoutMs,
        });
        if (result.timedOut || result.exitCode !== 0) return null;
        const count = Number.parseInt(result.stdout.trim(), 10);
        return Number.isFinite(count) && count >= 0 ? count : null;
      },
      isStreaming() {
        return !degraded;
      },
    };
  }

  return { create: createHandle };
}

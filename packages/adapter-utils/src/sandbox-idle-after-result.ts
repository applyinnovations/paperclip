import type { ProcessControlFailure } from "./sandbox-run-process-control.js";
import type { SandboxRunLogTailHandle } from "./sandbox-run-log-stream.js";
import type { RunProcessResult, TerminalResultCleanupOptions } from "./server-utils.js";

// Sandbox runs: end the process when the agent writes no output for
// `terminalResultCleanup.idleAfterResultMs` after its terminal result. An agent
// CLI such as `claude --print` does not exit while a background task or a
// scheduled wakeup is pending, so without this a finished run holds its slot
// until the sandbox shuts down.
//
// Off by default: the window is 0 unless the adapter config sets one or the
// server sets `PAPERCLIP_IDLE_AFTER_RESULT_SEC` (see resolveIdleAfterResultMs).
//
// The sandbox runner has no cancel, so the stop is a separate in-sandbox exec
// that signals the wrapped CLI and its marked children (SIGTERM, then SIGKILL
// after `graceSec`; see sandbox-run-process-control.ts). Any output re-arms the
// timer, so a background task that wakes the agent inside the window keeps the
// run going.
//
// The CLI often exits on SIGTERM while a detached child (its own process
// group, ignored stdio, a TERM handler) lives on without holding the wrapper's
// pipes open. So the escalation is not tied to the CLI's lifetime: once a stop
// started, `settle()` keeps checking for marked survivors until the grace
// period ends, then sends SIGKILL and checks again. The caller awaits it before
// it settles the run or restores the workspace. A stop whose cleanup cannot be
// confirmed (a signal exec failed, marked processes survive SIGKILL, or the
// survivors cannot be counted) is recorded separately from the adapter's terminal result.

export const IDLE_AFTER_RESULT_STOP_REASON = "idle_after_result";
export const IDLE_AFTER_RESULT_CLEANUP_FAILED_ERROR_CODE = "idle_after_result_cleanup_failed";
export const IDLE_AFTER_RESULT_CLEANUP_FAILED_MESSAGE =
  "Idle-after-result stop could not confirm that the run's background processes were stopped";
/** Server-wide default window in seconds when the adapter config sets none. Unset or 0: off. */
export const IDLE_AFTER_RESULT_SEC_ENV = "PAPERCLIP_IDLE_AFTER_RESULT_SEC";

const IDLE_AFTER_RESULT_SURVIVOR_POLL_MS = 500;
const IDLE_AFTER_RESULT_KILL_CONFIRM_MS = 3_000;

export interface IdleAfterResultStopEvidence {
  kind: "idle_after_result";
  stopped: true;
  stopReason: typeof IDLE_AFTER_RESULT_STOP_REASON;
  idleMs: number;
  signal: "SIGTERM" | "SIGKILL";
  forceKilled: boolean;
  rawExitCode: number | null;
  // True only when every signal exec completed and a count found no process
  // carrying the run marker. False means a signal exec failed, marked
  // processes survived SIGKILL, or the survivors could not be counted.
  cleanupConfirmed: boolean;
  cleanupFailureReason?: "proc_unavailable" | "signal_exec_failed" | "surviving_processes" | "count_exec_failed" | null;
  cleanupDiagnostic?: string | null;
  // Marked processes still alive after the final check; null when unknown.
  survivingProcesses: number | null;
}

function toNonNegativeSec(value: unknown): number | null {
  const parsed = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * The idle window in ms: the adapter config's `idleAfterResultSec` when set,
 * else `PAPERCLIP_IDLE_AFTER_RESULT_SEC`, else 0 (disabled).
 */
export function resolveIdleAfterResultMs(
  configValue: unknown,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const sec = toNonNegativeSec(configValue) ?? toNonNegativeSec(env[IDLE_AFTER_RESULT_SEC_ENV]) ?? 0;
  return Math.floor(sec * 1000);
}

type IdleAfterResultResult = Pick<RunProcessResult, "idleAfterResult">;

/** True when an idle stop could not confirm its process cleanup. */
export function isIdleAfterResultCleanupFailure(result: IdleAfterResultResult): boolean {
  return result.idleAfterResult?.cleanupConfirmed === false;
}

/**
 * `resultJson` fields for an idle-stopped run: the evidence always, and a
 * cleanup-specific stop reason only on a succeeded run.
 */
export function idleAfterResultJsonFields(
  result: IdleAfterResultResult,
  succeeded: boolean,
): Record<string, unknown> {
  const evidence = result.idleAfterResult;
  if (!evidence) return {};
  return {
    ...(succeeded ? {
      stopReason: evidence.cleanupConfirmed ? IDLE_AFTER_RESULT_STOP_REASON : "idle_after_result_cleanup_unconfirmed",
    } : {}),
    idleAfterResult: evidence,
  };
}

export interface IdleAfterResultMonitorOptions {
  terminalResultCleanup?: TerminalResultCleanupOptions;
  graceSec: number;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}

export interface IdleAfterResultMonitor {
  /** The run-log sink to start the tail with. Forwards every chunk to `options.onLog`. */
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  /** Called once the CLI exited: completes a stop's process cleanup and applies it to the result. */
  settle: (result: RunProcessResult) => Promise<RunProcessResult>;
  /** Error path: completes a stop in progress (best effort) before the caller restores the workspace. */
  abort: () => Promise<void>;
}

/** Null when the tail is absent, has no process control, or the window is 0. */
export function createIdleAfterResultMonitor(
  runLogTail: SandboxRunLogTailHandle | null,
  options: IdleAfterResultMonitorOptions,
): IdleAfterResultMonitor | null {
  const cleanup = options.terminalResultCleanup;
  const idleMs = Math.max(0, Math.floor(cleanup?.idleAfterResultMs ?? 0));
  const control = runLogTail?.processControl;
  if (!cleanup || idleMs <= 0 || !control) return null;
  const graceMs = Math.max(1, options.graceSec) * 1000;

  let pendingStdout = "";
  let resultSeen = false;
  // Set once the CLI exited (or the run failed): no new stop may start.
  let closed = false;
  let stopSignal: "SIGTERM" | "SIGKILL" | null = null;
  let termSent: Promise<void> | null = null;
  let termCompletedAt = 0;
  let killSent: Promise<void> | null = null;
  let signalFailure: string | null = null;
  let countFailure: ProcessControlFailure | undefined;
  let cleanupFailureReason: IdleAfterResultStopEvidence["cleanupFailureReason"] = null;
  let cleanupDiagnostic: string | null = null;
  let cleanupConfirmed: boolean | null = null;
  let survivors: number | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;

  const note = async (line: string) => {
    await options.onLog("stderr", `[paperclip] ${line}\n`).catch(() => undefined);
  };

  // Keep raw exec stderr and transport errors out of issue comments.
  function describeFailure(failure?: ProcessControlFailure) {
    switch (failure?.kind) {
      case "exec_failed": return `exec failed (exit ${failure.exitCode ?? "unknown"})`;
      case "timed_out": return "exec timed out";
      case "invalid_output": return "exec returned invalid output";
      case "proc_unavailable": return `/proc is unavailable on ${failure.os}. The CLI tree was targeted via ps, but detached children cannot be audited in the sandbox.`;
      default: return "exec failed";
    }
  }

  const sendSignal = async (signal: "TERM" | "KILL") => {
    let failure: ProcessControlFailure | undefined;
    const sent = await control.signalProcess(signal, (reason) => { failure = reason; }).catch(() => false);
    if (!sent) {
      signalFailure = `SIG${signal} ${describeFailure(failure)}`;
      await note(`Idle-after-result stop: ${signalFailure}`);
    }
  };

  const sendKill = (): Promise<void> => {
    if (killTimer) clearTimeout(killTimer);
    killTimer = null;
    if (!killSent) {
      stopSignal = "SIGKILL";
      killSent = sendSignal("KILL");
    }
    return killSent;
  };

  const countSurvivors = async (): Promise<number | null> => {
    countFailure = undefined;
    return control.countMarkedProcesses((reason) => { countFailure = reason; }).catch(() => null);
  };

  const onIdle = () => {
    idleTimer = null;
    if (closed || stopSignal) return;
    // A degraded tail no longer delivers live output, so silence proves nothing.
    if (!control.isStreaming()) return;
    stopSignal = "SIGTERM";
    termSent = (async () => {
      await note(
        `No agent output for ${Math.round(idleMs / 1000)}s after the final result; ending the run (stop reason: ${IDLE_AFTER_RESULT_STOP_REASON}).`,
      );
      await sendSignal("TERM");
      termCompletedAt = Date.now();
      // Escalate while the CLI is still running. This timer is not cleared
      // when the CLI exits; `finish()` takes over and shares the same send.
      if (!killSent) killTimer = setTimeout(() => void sendKill(), graceMs);
    })();
  };

  const armIdleTimer = () => {
    if (closed || stopSignal) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(onIdle, idleMs);
  };

  const detectResult = (stream: "stdout" | "stderr", chunk: string) => {
    if (resultSeen || stream !== "stdout") return;
    pendingStdout += chunk;
    const lastNewline = pendingStdout.lastIndexOf("\n");
    if (lastNewline < 0) return;
    const completeLines = pendingStdout.slice(0, lastNewline + 1);
    pendingStdout = pendingStdout.slice(lastNewline + 1);
    try {
      resultSeen = cleanup.hasTerminalResult({ stdout: completeLines, stderr: "" });
    } catch {
      resultSeen = false;
    }
    if (resultSeen) pendingStdout = "";
  };

  const closeIdleTimer = () => {
    closed = true;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  };

  const dispose = () => {
    closeIdleTimer();
    if (killTimer) clearTimeout(killTimer);
    killTimer = null;
  };

  // Completes the stop's process cleanup once the CLI exited.
  const finish = async () => {
    closeIdleTimer();
    if (!stopSignal || !termSent) return;
    await termSent;
    const killDeadline = termCompletedAt + graceMs;
    if (!killSent) {
      // Marked children may still be shutting down on SIGTERM. Wait for
      // them up to the grace period; without a survivor count, wait it out.
      for (;;) {
        survivors = await countSurvivors();
        if (survivors === 0 || killSent) break;
        // A missing process filesystem cannot recover on the next poll.
        if (countFailure?.kind === "proc_unavailable") {
          await new Promise((resolve) => setTimeout(resolve, Math.max(0, killDeadline - Date.now())));
          break;
        }
        const remainingMs = killDeadline - Date.now();
        if (remainingMs <= 0) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(IDLE_AFTER_RESULT_SURVIVOR_POLL_MS, remainingMs)));
      }
    }
    if (survivors !== 0 || killSent) {
      await sendKill();
      // A SIGKILLed process can take a moment to leave /proc, and a single
      // count exec can fail transiently, so re-count for a short window.
      const confirmDeadline = Date.now() + IDLE_AFTER_RESULT_KILL_CONFIRM_MS;
      for (;;) {
        survivors = await countSurvivors();
        if (survivors === 0 || countFailure?.kind === "proc_unavailable") break;
        const remainingMs = confirmDeadline - Date.now();
        if (remainingMs <= 0) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(IDLE_AFTER_RESULT_SURVIVOR_POLL_MS, remainingMs)));
      }
    }
    if (killTimer) clearTimeout(killTimer);
    killTimer = null;
    // Only a counted zero and successful signal execs prove cleanup.
    cleanupConfirmed = !signalFailure && survivors === 0;
    if (cleanupConfirmed) return;
    const surviving = survivors ? `${survivors} marked process(es) survived SIGKILL` : null;
    if (signalFailure) {
      cleanupFailureReason = "signal_exec_failed";
      cleanupDiagnostic = [signalFailure, surviving].filter(Boolean).join(". ");
    } else if (surviving) {
      cleanupFailureReason = "surviving_processes";
      cleanupDiagnostic = surviving;
    } else if (countFailure?.kind === "proc_unavailable") {
      cleanupFailureReason = "proc_unavailable";
      cleanupDiagnostic = describeFailure(countFailure);
    } else {
      cleanupFailureReason = "count_exec_failed";
      cleanupDiagnostic = `Marked processes could not be counted (${describeFailure(countFailure)})`;
    }
    await note(`Idle-after-result cleanup unconfirmed: ${cleanupDiagnostic}`);
  };

  const applyTo = (result: RunProcessResult): RunProcessResult => {
    if (!stopSignal || result.timedOut) return result;
    const confirmed = cleanupConfirmed === true;
    const evidence: IdleAfterResultStopEvidence = {
      kind: "idle_after_result",
      stopped: true,
      stopReason: IDLE_AFTER_RESULT_STOP_REASON,
      idleMs,
      signal: stopSignal,
      forceKilled: stopSignal === "SIGKILL",
      rawExitCode: result.exitCode,
      cleanupConfirmed: confirmed,
      cleanupFailureReason,
      cleanupDiagnostic,
      survivingProcesses: survivors,
    };
    if (!confirmed) {
      return {
        ...result,
        exitCode: result.exitCode !== null && result.exitCode !== 0 ? result.exitCode : 1,
        errorCode: result.errorCode ?? IDLE_AFTER_RESULT_CLEANUP_FAILED_ERROR_CODE,
        idleAfterResult: evidence,
      };
    }
    return { ...result, exitCode: 0, signal: null, idleAfterResult: evidence };
  };

  return {
    async onLog(stream, chunk) {
      detectResult(stream, chunk);
      if (resultSeen) armIdleTimer();
      await options.onLog(stream, chunk);
    },
    async settle(result) {
      await finish();
      return applyTo(result);
    },
    async abort() {
      // The run fails either way, but a stop already in progress still has to
      // finish before the caller restores the workspace.
      await finish().catch(() => dispose());
    },
  };
}

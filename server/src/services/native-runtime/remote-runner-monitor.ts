import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT } from "./remote-runner-recovery-diagnostics.js";
import { readRemoteRunnerRecoveryProbe, REMOTE_RUNNER_RECOVERY_PROBE_BUDGET_MS } from "./remote-runner-recovery-probe.js";

// Check immediately and after each sleep. The verifier sets -e so a failed
// Node check ends the shell with its exact status before any further sleep.
// Leave time for Node startup on each pass and transport within the 25s cap.
export const REMOTE_RUNNER_MONITOR_SCRIPT = [
  "remaining=22",
  "while :; do",
  REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT,
  'test "$remaining" -gt 0 || exit 0',
  "remaining=$((remaining - 1))",
  "sleep 0.9",
  "done",
].join("\n");

export function readRemoteRunnerMonitor(
  runner: CommandManagedRuntimeRunner,
  identityPath: string,
  nonce: string,
  runnerId: string,
  pid: number,
  generation?: string | null,
) {
  const args = (script: string) => [
    "-c", script, "paperclip-runner-monitor", identityPath, nonce, runnerId, String(pid),
    ...(generation ? [generation] : []),
  ];
  return readRemoteRunnerRecoveryProbe({
    runner,
    stage: "process_verification",
    deadline: Date.now() + REMOTE_RUNNER_RECOVERY_PROBE_BUDGET_MS,
    readOnly: true,
    request: { command: "sh", args: args(REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT), bypassSession: true },
    longPoll: { args: args(REMOTE_RUNNER_MONITOR_SCRIPT), timeoutMs: 25_000 },
  });
}

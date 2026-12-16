# One `heartbeat run finished` log line per terminal run

- Branch: `APP-1131-build-alert-on-bursts-of-failed-agent-runs-per-company-and-error-code-needs-a-run-finished-log-line` ([#166](https://github.com/applyinnovations/paperclip/pull/166))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

Detection gap (APP-1131): the server logged nothing when a run finished, and the opt-in product telemetry is off on xlab, so bursts of failed runs (APP-577: 50+ in 30 min; APP-342: 17 failed git exports) could not be alerted on and were found by hand.

`emitAgentTaskRun`, which every terminal path calls (legacy, native, recovery, watchdog, cancel), now logs `msg="heartbeat run finished"` with `status`, `errorCode`, `companyId`, `agentId`, `issueId`, `runId` and `durationMs`, before the telemetry check. The line has no error text, prompt or model output. The Loki rules `PaperclipAgentRunFailureBurst` and `PaperclipAgentRunWorkspaceSyncFailures` (applyinnovations/deployments) read it, so keep the message and field names stable. No schema change.

## Where it lives

- `server/src/services/agent-task-run-telemetry.ts`: new exported `logHeartbeatRunFinished` and one call at the top of `emitAgentTaskRun`; `companyId` and `errorCode` added to the `TelemetryRun` pick and to the `emitAgentTaskRunById` select.
- Tests: `server/src/__tests__/agent-task-run-telemetry.test.ts` (upstream file, two added cases).

## Why `keep-minimal`

The only place every terminal status passes through is upstream's `emitAgentTaskRun`; there is no run-finished hook for a plugin to subscribe to. The change is one appended call plus a self-contained function. It is generic run-outcome logging; offer it upstream and switch to `upstream-pr` with the link. Drop it (`drop-on-upstream`) if upstream logs terminal runs itself, and repoint the Loki rules at upstream's line.

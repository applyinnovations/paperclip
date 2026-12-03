# A lost sandbox is its own failure class with a capacity-waiting retry

- Branch: `APP-2707-server-classify-sandbox-loss-as-its-own-failure-class-with-a-capacity-waiting-retry-app-2679-slice-2`
- Upstream status: Not yet offered; generic, upstream candidate together with `app-2679-sandbox-lease-pinned-to-pod-uid.md`
- Disposition: `keep-minimal` — the policy lives in new files; upstream files gain only one-line hooks, which settlement ordering and recovery ownership need inside the upstream functions. Offer upstream with the slice 1 marker; drop on upstream if it lands.

When a sandbox provider reports that a run's sandbox is gone (`[paperclip:sandbox_lost]` in the failing command's stderr or the thrown error, `metadata.sandboxLost` on the command result; APP-2679 slice 1), the run is recorded as `sandbox_lost` instead of `adapter_failed` or `setup_failed`, whatever downstream code the adapter reported. It is retried on its own lane, `sandbox_lost_wait` (10 attempts, 120 s apart), instead of the two transient retries (30 s, 60 s): a replacement pod that is still Pending is waiting for capacity, not failing. Like the Runner update wait, the lane keeps its own counter and never spends the failure budget, keeps an answered interaction through the wait, and generic continuation recovery treats the code as owned by its lane. Mid-run losses still pass the legacy reconciliation gate: conversation adapters continue the conversation; other adapters are held for reconciliation as before.

## Where the code lives

New files hold all of the policy:

- `server/src/services/sandbox-lost.ts`: the marker, code, lane constants, the classifier (`isSandboxLostFailure`, `sandboxLostErrorCode`) and `isSandboxLostRun`.
- `server/src/services/heartbeat/sandbox-lost-retry.ts`: lane selection (`withSandboxLostRetry`), the lane's budget check (`sandboxLostRetryBudgetSpent`), and the `failRun` settlement hook (`scheduleSandboxLostRetry`).
- `sandbox-lost.test.ts` and `heartbeat/sandbox-lost-retry.test.ts`: classification, schedule, accounting, interaction continuation, legacy reconciliation and continuation ownership.

## Why the remaining hooks stay in upstream files

Each hook is one line or one list entry. None can move into a seam without changing who settles the run or who owns its retry.

- `heartbeat/run-completion.ts`, error-code chains in `completeRun`, `failRun` and `failRunSetup` (one `sandboxLostErrorCode(...) ??` line each). The code is chosen and persisted in the same settlement write as the failure. Liveness classification, the issue comment policy and retry scheduling all read that persisted code afterwards. Reclassifying after settlement would mean a second write that those readers could race. Its position in the chain matters as well: it comes before the adapter's downstream code in `completeRun`, and in `failRun` and `failRunSetup` it comes after storage, preparation-timeout, Kubernetes-API-unavailable and Runner-mismatch codes, which keep their own owners.
- `heartbeat/run-completion.ts`, retry calls in `completeRun` (one condition term) and `failRun` (one `scheduleSandboxLostRetry(...)` call plus the `fallbackRetry` and `suppressImmediateRecovery` guards). These calls run before `releaseIssueExecutionAndPromote`, which promotes queued work. The retry has to be scheduled first, so the lane claims the successor before the issue is released and suppresses competing immediate recovery. A post-settlement hook would run after the release and race promotion. `failRunSetup` needs no hook: the code is a transient preparation code, and the scheduler picks the lane.
- `heartbeat/retries.ts`: `withSandboxLostRetry` in `scheduleBoundedRetryForRun` and `sandboxLostRetryBudgetSpent` in `failedRunRetryBudgetSpent` (one call each). Every caller of the scheduler (settlement, `heartbeat.ts` and the recovery paths inside `retries.ts`) must get the long lane and the lane's budget. Only the scheduler and its budget check are common to all of them.
- `failed-preparation-retry.ts` (`TRANSIENT_WORKSPACE_PREPARATION_CODES`), `execution-recovery-attempt.ts` (uncharged lanes), `legacy-execution-recovery.ts` (bootstrap gate), `recovery/service.ts` (non-retryable continuation codes), `run-dispatch` wake context (`PREPARATION_WAIT_RETRY_REASONS`, keeping answered interactions and explicit user continuations through the wait). Each adds one entry to an existing closed list. These lists have no registry, and each decides which code a recovery owner may act on. Leaving `sandbox_lost` out of any of them would charge the failure budget, start a second recovery chain or drop an answered interaction.
- `heartbeat/retries.test.ts` and `heartbeat/run-completion.test.ts` keep one appended block each. These blocks drive the real scheduler and settlement through embedded-Postgres fixtures defined in those files. A new file would have to copy those fixtures.

# Dispatch a claimed heartbeat run when a post-claim step of `claimQueuedRun` fails

- Branch: `APP-2514-don-t-strand-a-queued-run-when-claimqueuedrun-throws-after-its-own-claim-commits` ([#251](https://github.com/applyinnovations/paperclip/pull/251))
- Upstream status: Not yet offered; generic bug fix, upstream candidate
- Disposition: keep-minimal

`claimQueuedRun` commits the run as `running`, then publishes status events, marks the wake request `claimed` and re-stamps the issue execution lock outside the claim transaction. If one of those steps threw (for example a 40001), the claim rejected, `startNextQueuedRunForAgent` never dispatched the run, and it stayed `running` with nothing executing until recovery failed it as `process_lost` about 5 minutes later. Each post-commit step now runs best-effort: a failure is logged at `error` with the step, run, agent, company and SQLSTATE, and the claimed row is still returned, so the run is dispatched exactly once. Each step is safe to skip: run completion settles the wake request, and the claim transaction already binds the issue lock. `CrashPointReached` still propagates. No schema or API change.

## Where it lives

- `server/src/services/heartbeat/queue.ts`: a small best-effort wrapper around the three existing post-commit steps in `claimQueuedRun`.
- `server/src/services/heartbeat/queue.test.ts`: one appended, parameterised regression case.

## Why keep-minimal and not a seam

The fix is a bug fix in upstream code (layer 2), not a feature. The guarded steps are inline in `claimQueuedRun` and use its locals (the claimed row, the wake request id, the agent). Moving them behind a seam would restructure an upstream hot function and add more fork surface than the wrapper itself. The test uses that file's real-database claim harness, so it stays in `queue.test.ts`. Offer it upstream as is; drop this record when upstream carries an equivalent fix.

## Checkpoint `f91e05406d0c` (APP-1766)

Upstream left the three post-commit steps of `claimQueuedRun` as they were, so the wrapper applies unchanged. Only the `crash-points` import line conflicted, and it now also keeps upstream's added imports. The regression case sits after upstream's new claim-batch and shutdown-admission tests.

## Checkpoint `1aadbd1962a8`

Upstream now claims the wake request and binds the issue execution lock inside the claim transaction (`wakeupAlreadyClaimedInTx`, `issueExecutionBoundInClaimTx`), hands each claim the pass's prefetched agent, and dropped the agent lookup from the post-commit execution-lock stamp. The wrapper still guards the remaining post-commit steps unchanged. In `queue.test.ts` the `execution_lock_stamp` case is gone (the claim transaction binds the assignee's lock, so the step no longer runs on that path and has no agent lookup to fail), and the APP-2222 case "still executes runs claimed earlier when a later claim hits a transient DB error" now injects its 40001 through the per-claim budget read instead of `getAgent`.

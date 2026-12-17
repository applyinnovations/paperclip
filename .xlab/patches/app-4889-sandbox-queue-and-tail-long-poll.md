# Long-poll the queue_v1 sandbox callback bridge and run-log tail inside the sandbox

- Branch: `APP-4889-long-poll-the-queue_v1-bridge-and-run-log-tail-inside-the-sandbox-instead-of-exec-polling-every-100-250-ms`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal
- Review-by: 2027-03-16
- Why-not-Layer-0: The two host polling loops (`startSandboxCallbackBridgeWorker` and `createSandboxRunLogTailFactory`) live inside `@paperclipai/adapter-utils` and drive the Kubernetes `pods/exec` rate directly; neither a plugin nor deployment config can turn their fixed-interval host exec loops into in-sandbox blocking waits or fold request reads into the poll exec.

Production Kubernetes sandboxes run on the `queue_v1` file bridge (no `duplexCommandStream`), where two host loops exec'd into every active sandbox at fixed short intervals even when idle: `startSandboxCallbackBridgeWorker` called `listJsonFiles` every 100 ms (~10 execs/s, plus separate `fileSize`/`readTextFile` execs per request) and `createSandboxRunLogTailFactory` ticked every 250 ms (4 execs/s). Together they generated ~840 idle execs/min per sandbox (~52 `pods/exec`/s cluster-wide and ~12.9 GB/day of kube-audit logs; APP-4889 / APP-4767).

This change moves both wait loops inside the sandbox in pure POSIX `sh` (`sh` and `bash` compatible) and folds bridge request stat/read into the wait exec:

- **Bridge long-poll + folded read:** `createCommandManagedSandboxCallbackBridgeQueueClient` implements an optional `waitForJsonFiles` method that checks `requests/*.json` locally every ~100 ms up to a bounded wait (8 s by default, staying below `DEFAULT_BRIDGE_ITERATION_TIMEOUT_MS = 10 s` and `DEFAULT_BRIDGE_WATCHDOG_TIMEOUT_MS = 20 s`), skips host-guarded filenames, and returns each ready file's name, byte size, and bounded base64 body in the same exec. Oversize envelopes (`> maxEnvelopeBytes`) are flagged without reading past the limit and still return 413; oversize bodies still return 400; filesystem and test-double queue clients fall back to `listJsonFiles`.
- **Run-log tail long-poll + tick rate limit:** each tail tick prepends a POSIX `sh` wait loop that returns as soon as either log file grows past its current byte offset, the wrapped command's status file appears, or the bounded wait elapses (30 s under a 35 s default `tickTimeoutMs`). While output is flowing, consecutive tick starts are spaced by at least 1 s (≤1 tick/s) unless a caller explicitly sets a smaller `pollIntervalMs`. `finish()` and `abort()` bound drain waits and suppress late emissions.
- Combined idle exec rate drops from ~840 to ≤10 bridge+tail execs per idle minute per sandbox.

## Where it lives

- Seams (new files):
  - `packages/adapter-utils/src/sandbox-callback-bridge-long-poll.ts` and `packages/adapter-utils/src/sandbox-callback-bridge-long-poll.test.ts`
  - `packages/adapter-utils/src/sandbox-run-log-long-poll.ts` and `packages/adapter-utils/src/sandbox-run-log-long-poll.test.ts`
- Minimal inline hooks:
  - `packages/adapter-utils/src/sandbox-callback-bridge.ts`: optional `waitForJsonFiles` on `SandboxCallbackBridgeQueueClient` and `createCommandManagedSandboxCallbackBridgeQueueClient`, `pollBridgeRequests` in the poll loop, and optional prefetched size/body threaded through `dispatchRequestFile` into `processRequestFile`. A `recoveryWriteEpoch` counter (bumped by every recovery 503 write) invalidates prefetched data captured before a recovery pass (watchdog / sandbox-lost / worker failure `failPendingRequests`), so a request recovery already answered falls back to the live read path and is skipped instead of being forwarded. Rebased past APP-5454 (PR #466: concurrent dispatch, per-request failure isolation, sandbox-channel watchdog liveness).
  - `packages/adapter-utils/src/sandbox-run-log-stream.ts`: `resolveTailLongPollConfig`, `buildRunLogTailWaitPrefix`, `computeNextTailSleepMs`, and bounded stop drain in `stopLoop`.
- Upstream test files are unchanged.

## Why `keep-minimal`

Both polling loops and their request-guard / byte-offset state live inside private closures in `sandbox-callback-bridge.ts` and `sandbox-run-log-stream.ts`. All shell script builders, wire parsers, timeout bounds, and rate-limit calculations are isolated in the two fork seam files so the upstream diff stays small. Drop (`drop-on-upstream`) once upstream ships in-sandbox long-polling or native HTTP/2 duplex transport for Kubernetes sandboxes.

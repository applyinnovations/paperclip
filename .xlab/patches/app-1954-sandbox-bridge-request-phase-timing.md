# Sandbox callback bridge logs each request's phase timings when it times out or runs past half its budget

- Branch: `APP-1954-sandbox-callback-bridge-requests-still-time-out-at-10s-on-an-unthrottled-paperclip-server` ([#219](https://github.com/applyinnovations/paperclip/pull/219))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

The `queue_v1` worker gives each request one per-iteration budget (10 s) that covers its sandbox execs (stat, read, response write, remove) and the forwarded API call. A timeout logged only `process request <id>.json timed out after 10000ms`, so nobody could tell a slow API forward from a slow sandbox channel. On xlab that line came 100-370 times an hour on 2026-12-02 (APP-1954). The cause, found by hand, was the server's API latency (a saturated database pool), not the sandbox.

On a timeout, the run-trace error (`sandbox.callbackBridge.workerFailed`) and its warn line now end with `(phase forward, 10003ms: stat 412ms, read 455ms, authorize 0ms, forward 9136ms)`. A request that finishes but used half its budget or more logs `sandbox callback bridge slow request <file>: …` in the same format. The 503/504 bodies sent to the caller are unchanged.

## Where it lives

- Seam (new files): `packages/adapter-utils/src/sandbox-callback-bridge-timing.ts` (the phase timer, the slow-request log and the timeout message format) and `packages/adapter-utils/src/sandbox-callback-bridge-timing.test.ts` (all regression tests). Upstream's `sandbox-callback-bridge.test.ts` is unchanged.
- Inline in `packages/adapter-utils/src/sandbox-callback-bridge.ts`, one line each: an appended import; five `timing.enter(...)` marks (`stat`, `read`, `authorize`, `forward`, `respond`); `processRequestFile` takes the timer as a defaulted second parameter, and the poll loop creates it, passes it, calls `reportSlowBridgeRequest` after a success and wraps the run-trace error with `withBridgeRequestTiming`.

## Why `keep-minimal`

The phases are the steps of `processRequestFile` and the budget is the poll loop's `withTimeout`, both inside the closure `startSandboxCallbackBridgeWorker` builds. The worker exposes no hook between those steps: the queue client sees the execs but not the authorize and forward steps or the request they belong to, `handleRequest` sees only the forward, and `runtimeSpan` wraps the whole request. So a plugin, adapter, wrapper or env flag cannot tell which step a timed-out request was in; only marks at the step boundaries can. Those marks and the two calls in the loop are all that stays inline.

Drop this record (`drop-on-upstream`) if upstream adds per-step timing or a step hook to the worker. It is generic: offer it upstream after merge, and switch to `upstream-pr` with the PR link once offered.

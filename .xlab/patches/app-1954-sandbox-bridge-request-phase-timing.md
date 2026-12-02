# Sandbox callback bridge logs each request's phase timings when it times out or runs past half its budget

- Branch: `APP-1954-sandbox-callback-bridge-requests-still-time-out-at-10s-on-an-unthrottled-paperclip-server` ([#219](https://github.com/applyinnovations/paperclip/pull/219))
- Upstream status: Not yet offered; generic, to be offered upstream after merge
- Disposition: upstream-pr

The `queue_v1` worker gives each request one per-iteration budget (10 s) that covers its sandbox execs (stat, read, response write, remove) and the forwarded API call. A timeout logged only `process request <id>.json timed out after 10000ms`, so nobody could tell a slow API forward from a slow sandbox channel. On xlab that line came 100-370 times an hour on 2026-12-02 (APP-1954). The cause, found by hand, was the server's API latency (a saturated database pool), not the sandbox.

`startSandboxCallbackBridgeWorker` now times each phase of a request (`stat`, `read`, `authorize`, `forward`, `respond`) with a small local helper and passes it into `processRequestFile`. On a timeout, the run-trace error (`sandbox.callbackBridge.workerFailed`) and its warn line end with `(phase forward, 10003ms: stat 412ms, read 455ms, authorize 0ms, forward 9136ms)`. A request that finishes but used half its budget or more logs `sandbox callback bridge slow request <file>: …` in the same format. The 503/504 bodies sent to the caller are unchanged. Upstream code changes only inside `sandbox-callback-bridge.ts`: phase marks at the existing step boundaries, and the two log points in the poll loop.

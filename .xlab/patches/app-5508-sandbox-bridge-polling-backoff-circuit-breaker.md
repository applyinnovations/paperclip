# Sandbox callback bridge adaptive idle backoff and HTTP/2 transport circuit breaker

- Branch: `APP-5508-sandbox-callback-bridge-stop-100ms-exec-polling-storm-on-mac-lanes-and-circuit-break-repeated-http-2-transport-`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

When a remote sandbox provider uses the `queue_v1` file-based callback bridge (because direct cluster-local API callbacks are unreachable and `http2_v1` duplex channels are unavailable or gated off), two host-side loops polled the sandbox continuously at fixed short intervals:

1. `startSandboxCallbackBridgeWorker` (`packages/adapter-utils/src/sandbox-callback-bridge.ts`) polled `listJsonFiles` every `100ms` (`600/min`) even while completely idle.
2. `createSandboxRunLogTailFactory` (`packages/adapter-utils/src/sandbox-run-log-stream.ts`) polled log files every `250ms` (`240/min`) even when no output bytes arrived.
3. On poll failure in `startSandboxCallbackBridgeWorker`, `consecutivePollFailures` was unbounded, retrying broken HTTP/2 sessions (`NGHTTP2_ENHANCE_YOUR_CALM`) hundreds of times over ~30 minutes.

In production on 2026-12-07 (APP-5431 / APP-5508), a single remote agent run generated 50,167 `Exec` RPCs in 32 minutes until Node.js HTTP/2 broke with `NGHTTP2_ENHANCE_YOUR_CALM`, and the worker then logged `transient poll failure 1..340; retrying` for 29 more minutes against the broken session.

This patch adds:

- **Adaptive idle backoff:** `100ms` active → exponential backoff capped at `2_000ms` idle (`30/min`, clamped safely below `watchdogTimeoutMs / 4` for short watchdog budgets and woken immediately on `stop()`) for the `queue_v1` bridge worker, and `250ms` active → `2_000ms` idle (`30/min`) for run-log tailing (combined idle rate `60/min < 100/min`), snapping back immediately to the active interval when requests or output bytes arrive.
- **Bounded transport-error circuit breaker:** classifies fatal HTTP/2 and broken-channel transport errors (`NGHTTP2_*`, `ERR_HTTP2_*`, `GOAWAY`, `EPIPE`/`broken pipe`, `ERR_IPC_CHANNEL_CLOSED`, `ECONNREFUSED`, dead plugin workers) across `error`, `.cause`, and `AggregateError.errors`. Trips open after 5 consecutive fatal transport errors (or 20 consecutive unrecognized poll failures), surfaces the error once on the run trace, aborts in-flight host handlers without making further RPCs against the dead transport (including on `stop()`), and exits the poll loop cleanly while still letting transient 1–4 failure blips recover.

## Where it lives

- Seam (new files): `packages/adapter-utils/src/sandbox-callback-bridge-polling.ts` (adaptive backoff, watchdog-safe clamp, cancelable sleep, fatal transport error classifier, and circuit breaker) and `packages/adapter-utils/src/sandbox-callback-bridge-polling.test.ts` (all unit and integration tests). Upstream's `sandbox-callback-bridge.test.ts` and `execution-target-sandbox.test.ts` are unchanged.
- Inline in `packages/adapter-utils/src/sandbox-callback-bridge.ts` and `packages/adapter-utils/src/sandbox-run-log-stream.ts`: minimal seam hooks connecting the poll loops, failure handlers, backstop guards, and `stop()` wakeups to the new module.

## Why `keep-minimal`

Both polling loops and the worker's `inFlightRequestGuards` / `stop()` closure live inside `startSandboxCallbackBridgeWorker` and `createSandboxRunLogTailFactory`, with no external hook to modulate poll cadence or stop the loop on repeated transport failures. Keeping the policy in `sandbox-callback-bridge-polling.ts` confines inline edits to thin wiring calls. Drop this record (`drop-on-upstream`) once upstream ships equivalent adaptive backoff and circuit-breaking; offer it upstream and update `Disposition:` to `upstream-pr` with the PR link.

# Isolate sandbox callback bridge single-request timeouts and decouple watchdog liveness

- Branch: `APP-5454-build-isolate-sandbox-callback-bridge-timeouts-and-decouple-watchdog-liveness-app-5215`
- Upstream status: Not yet offered; generic `queue_v1` bridge worker reliability fix (upstream candidate)
- Disposition: keep-minimal
- Review-by: 2027-03-16
- Why-not-Layer-0: The `queue_v1` poll loop, per-request timeout catch, `inFlightRequestGuards`, and sandbox-unresponsive watchdog all live inside the private closure of `startSandboxCallbackBridgeWorker` in `packages/adapter-utils/src/sandbox-callback-bridge.ts`. Neither a plugin, runtime container image, nor cluster config can isolate single-request timeouts from `failPendingRequests` or decouple watchdog liveness from host-side `handleRequest` latency.

In `startSandboxCallbackBridgeWorker`, processing `actionableFileNames` serially inside `for (const fileName of actionableFileNames)` caused two cascading failures whenever one Paperclip API call ran slowly on the host:

1. A single request timeout called `failPendingRequests(message, { abandonInFlight: true })`, aborting unrelated in-flight handlers and writing `HTTP 503` responses carrying the timed-out request's filename/ID to every other queued request in `requestsDir`.
2. `lastSuccessfulIterationAt` only advanced when the queue was empty or after a full `processRequestFile` (including host-side `forward`) completed, so slow Paperclip API calls tripped the 20s `"the sandbox connection is unresponsive"` watchdog even when sandbox exec I/O was healthy.

## Where it lives

- `packages/adapter-utils/src/sandbox-callback-bridge.ts` (`startSandboxCallbackBridgeWorker`):
  - Adds `failSingleRequest` + shared `writeRecovery503ForFile` so a single request timeout/error aborts and schedules the 504 backstop (or writes a retry-safe 503 if pre-handler) **only** for that request's `fileName`/`guard`. Reserves `failPendingRequests` strictly for sandbox-lost (`isSandboxLostError`), genuine sandbox-channel watchdog trips, and worker stop/drain.
  - Decouples host-side `forward` + response delivery from the poll loop with bounded concurrency (`DEFAULT_BRIDGE_MAX_CONCURRENT_REQUESTS = 4`, configurable via `maxConcurrentRequests`), preserving `inFlightRequestGuards`, `BridgeBodyReservation` byte budgets, exact-once write/backstop fences, `sandbox.callbackBridge.relayRequest` spans, and graceful stop draining.
  - Tracks sandbox-channel liveness (`lastSandboxChannelActivityAt`) from successful sandbox client I/O (`listJsonFiles`, `fileSize`, `readTextFile`, `writeBridgeResponse`, `remove`) rather than host-side `handleRequest` completion, so slow host API calls never false-trip the watchdog while a genuinely hung `listJsonFiles` still trips it cleanly.
- `packages/adapter-utils/src/sandbox-callback-bridge.test.ts`: adds regression tests covering concurrent single-request timeout isolation, unread queued-file isolation on abort-ignoring timeout, watchdog immunity when host-side `forward` exceeds `watchdogTimeoutMs` (including saturated concurrency slots), and genuine `listJsonFiles` hang detection after healthy traffic.

## Why `keep-minimal`

The fix modifies only the internal loop and recovery helpers inside `startSandboxCallbackBridgeWorker` plus adjacent regression tests, with no schema, API, or `listJsonFiles` client-contract changes. Offer it upstream and drop this record once upstream adopts it.

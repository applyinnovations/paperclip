# Test-full fixes from nightly `test-full-l5gmd`, group 3 (APP-3489): snapshot read-back abort, scoped voice reconcile, deterministic waits

- Branch: `APP-3489-fix-remaining-l5gmd-test-full-failures-heartbeat-run-waits-voice-migrations-connectclientdialog` ([#295](https://github.com/applyinnovations/paperclip/pull/295))
- Upstream status: Not yet offered; both product fixes are generic and are offered upstream after merge
- Disposition: upstream-pr

The nightly `test-full-l5gmd` (2 Dec, xlab `e3740912`) failed on these files after group 1 ([#289](https://github.com/applyinnovations/paperclip/pull/289), `app-2454-…md`). This group covers the files outside the heartbeat run waits:

- `server/src/services/remote-workspace-snapshot-storage.ts` (product bug): the verified read-back hashed its file through `createReadStream(file, { fd: handle.fd, autoClose: false, signal })`. On Node 24, a file stream given an already-aborted signal destroys itself while it is constructed and throws an uncaught `AbortError`, and a raw-fd stream aborted mid-read closes the descriptor that `handle.close()` then closes again (`EBADF`). A cohort migration aborts its peers' shared signal when one member fails, which is the nightly's uncaught `AbortError` in `remote-workspace-cohort-migration`. The read-back now checks the signal in the same tick and reads through `handle.createReadStream`, as the sibling readers in `remote-workspace-snapshot-archive.ts` and `remote-workspace-readonly-inventory.ts` already do. New regression test in `remote-workspace-snapshot-storage.test.ts`.
- `server/src/services/voice/voice-session-service.ts`, `voice-call-reports.ts`, `voice-inbound-service.ts`: the diagnostics/test `reconcile(limit)` worked instance-wide, so in `voice-session-store.integration` each call also pushed replies for every earlier fixture's live session (about 1.1 s per call, growing with the file). It takes an optional `companyId` that it passes to the recovery, reply-push, inbound-cleanup and report loaders, which already accept that scope. Unscoped calls are unchanged; no production caller uses it. The two nightly tests drop from 2.6 s and 1.3 s to about 0.1 s, and a new test proves the scope.
- `native-case-tools.integration`: the large-field read test pages through a smaller case (7 paged calls instead of 25), still spanning several pages per section and a generic response over 24 KiB.
- `workspace-recovery-warm-handoff`: the worker runs at most once per 15 s reconciliation interval, and its registration scan used that interval, so the HTTP retry waited 15 s of real time inside a 30 s budget. The test holds the worker through its `canRun` gate until just before the retry, so the retry's wake starts the first scan (22 s to 7 s).
- `nested-clone-migration`: the expire-and-restore test and the unpushed-branch protection are now two tests (9.3 s together, 6.3 s and 4.0 s apart).
- `ui/src/pages/apps/gateways/ConnectClientDialog.test.tsx`: the copy button is disabled until an effect selects the session token; the test now renders and clicks inside `act` instead of hoping one `setTimeout(0)` is enough.

## Footprint

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/remote-workspace-snapshot-storage.ts` | product fix | 1 line changed, 4 added in the read-back loop. Offer upstream; drop on intake |
| `server/src/services/voice/voice-session-service.ts`, `voice-call-reports.ts`, `voice-inbound-service.ts` | product change | Optional scope argument on the test/diagnostics `reconcile`, passed to loaders that already take it. Offer upstream; drop on intake |
| Five test files above and `remote-workspace-snapshot-storage.test.ts` | tests | Deterministic waits and smaller work instead of wall-clock budgets |

Neither product change can move into a seam. The read-back loop is inside upstream's `uploadWorkspaceSnapshot`, and a wrapper cannot reach the stream it creates. The voice scope has to reach the loaders inside upstream's `reconcile`, and a flag would only keep the instance-wide cost in tests.

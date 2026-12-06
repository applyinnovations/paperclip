# Test-full fixes from nightly `test-full-l5gmd`, group 3 (APP-3489): snapshot read-back abort, scoped voice reconcile, deterministic waits

- Branch: `APP-3489-fix-remaining-l5gmd-test-full-failures-heartbeat-run-waits-voice-migrations-connectclientdialog` ([#295](https://github.com/applyinnovations/paperclip/pull/295))
- Upstream status: Not yet offered. Upstream intention: offer the read-back fix and the scoped `reconcile` upstream after merge, together with the three upstream test edits they make pass (see "Upstream contribution")
- Disposition: keep-minimal

The nightly `test-full-l5gmd` (2 Dec, xlab `e3740912`) failed on these files after group 1 ([#289](https://github.com/applyinnovations/paperclip/pull/289), `app-2454-…md`). This group covers the files outside the heartbeat run waits:

- `server/src/services/remote-workspace-snapshot-storage.ts` (product bug): the verified read-back hashed its file through `createReadStream(file, { fd: handle.fd, autoClose: false, signal })`. On Node 24, a file stream given an already-aborted signal destroys itself while it is constructed and throws an uncaught `AbortError`, and a raw-fd stream aborted mid-read closes the descriptor that `handle.close()` then closes again (`EBADF`). A cohort migration aborts its peers' shared signal when one member fails, which is the nightly's uncaught `AbortError` in `remote-workspace-cohort-migration`. The read-back now checks the signal in the same tick and reads through `handle.createReadStream`, as the sibling readers in `remote-workspace-snapshot-archive.ts` and `remote-workspace-readonly-inventory.ts` already do. New regression test in `remote-workspace-snapshot-storage.test.ts`.
- `server/src/services/voice/voice-session-service.ts`, `voice-call-reports.ts`, `voice-inbound-service.ts`: the diagnostics/test `reconcile(limit)` worked instance-wide, so in `voice-session-store.integration` each call also pushed replies for every earlier fixture's live session (about 1.1 s per call, growing with the file). It takes an optional `companyId` that it passes to the recovery, reply-push, inbound-cleanup and report loaders, which already accept that scope. Unscoped calls are unchanged; no production caller uses it. The two nightly tests drop from 2.6 s and 1.3 s to about 0.1 s, and a new test proves the scope.
- `native-case-tools.integration`: the large-field read test pages through a smaller case (7 paged calls instead of 25), still spanning several pages per section and a generic response over 24 KiB.
- `workspace-recovery-warm-handoff`: the worker runs at most once per 15 s reconciliation interval, and its registration scan used that interval, so the HTTP retry waited 15 s of real time inside a 30 s budget. The test holds the worker through its `canRun` gate until just before the retry, so the retry's wake starts the first scan (22 s to 7 s).
- `nested-clone-migration` (fork-only file): the expire-and-restore test and the unpushed-branch protection are now two tests, and the file has a 60 s file-level budget. Its cases do bounded real Git and PostgreSQL work with no timer waits, and that work tracks host load: one case ran in 9.8 s and in 45 s alone on the same sandbox.
- `ui/src/pages/apps/gateways/ConnectClientDialog.test.tsx`: the copy button is disabled until an effect selects the session token; the test now renders and clicks inside `act` instead of hoping one `setTimeout(0)` is enough.

## Footprint

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/remote-workspace-snapshot-storage.ts` | product fix | 1 line changed, 4 added in the read-back loop. Offer upstream; drop on intake |
| `server/src/services/voice/voice-session-service.ts`, `voice-call-reports.ts`, `voice-inbound-service.ts` | product change | Optional scope argument on the test/diagnostics `reconcile`, passed to loaders that already take it. Offer upstream; drop on intake |
| Five test files above and `remote-workspace-snapshot-storage.test.ts` | tests | Deterministic waits and smaller work instead of wall-clock budgets |

## Why keep-minimal and not a seam

Every retained edit is checked against upstream `paperclipai/paperclip` `master` (`69144bc`). Six files exist upstream; four do not.

| File | Upstream? | Why it cannot move into a seam |
| --- | --- | --- |
| `server/src/services/remote-workspace-snapshot-storage.ts` | yes | The bug is the stream options inside upstream's `uploadWorkspaceSnapshot` read-back loop. A wrapper or plugin cannot reach the stream that function creates, and the uncaught `AbortError` is thrown from it. Footprint: 1 line changed, 4 added. |
| `server/src/services/voice/voice-session-service.ts`, `voice-call-reports.ts`, `voice-inbound-service.ts` | yes | The scope has to reach the loaders that upstream's `reconcile` calls internally. A new file could only call the unscoped `reconcile`, which keeps the instance-wide cost that times the tests out. An env flag would add a branch to the same function. Footprint: one optional parameter, passed through to loaders that already accept it. |
| `server/src/__tests__/voice-session-store.integration.test.ts` | yes (test) | The two nightly failures are upstream's own test cases. Moving them to a fork-only file would mean deleting or skipping them upstream-side, which is a larger diff and loses their coverage. The edit only passes the fixture's `companyId` to `reconcile` and adds one scope test next to them. |
| `server/src/services/native-runtime/native-case-tools.integration.test.ts` | yes (test) | Same: the failing case is upstream's. The edit shrinks its fixture (7 paged calls instead of 25) and keeps every assertion. |
| `server/src/services/workspace-recovery-warm-handoff.test.ts` | yes (test) | Same: the failing case is upstream's. The edit holds the worker through its existing `canRun` option, with no product change. |
| `server/src/__tests__/nested-clone-migration.test.ts`, `server/src/services/remote-workspace-snapshot-storage.test.ts`, `ui/src/pages/apps/gateways/ConnectClientDialog.test.tsx` | no | Fork-only files. They add no upstream footprint and cannot conflict on intake. |

## Upstream contribution

The read-back fix and the scoped `reconcile` are generic. After merge, offer them upstream as one PR with the three upstream test edits above. Drop this record's upstream rows when upstream ships an equivalent fix (for the read-back, any change that stops passing the caller's signal to a raw-fd `createReadStream`), and take upstream's version of the tests on that intake.

## Checkpoint f91e05406d0c (APP-1766, #255)

- Three files this record calls fork-only were upstream files that upstream pruned before the checkpoint: `nested-clone-migration.test.ts` and `remote-workspace-snapshot-storage.test.ts` (#22831), and `ConnectClientDialog.test.tsx` (#22679). Upstream's deletion is kept, and their edits here go with them.
- The read-back fix in `remote-workspace-snapshot-storage.ts` is dropped (`drop-on-upstream` for that row). Upstream now digests the read-back through `digestFileOffThread` on the open descriptor, with no raw-fd `createReadStream`, which is the drop condition above. Its regression test was in the pruned suite.
- The scoped voice `reconcile`, the `native-case-tools` and `workspace-recovery-warm-handoff` test edits carry over unchanged. In `voice-session-store.integration.test.ts`, the import line keeps both sides (`and`, `eq`, `inArray`, `sql`).

# A saved wake hinted by id is reconsidered at once, not after the reconstruction interval

- Branch: `APP-3422-deferred-request-hint-skips-reconstruction-interval` ([#305](https://github.com/applyinnovations/paperclip/pull/305))
- Upstream status: Not yet offered
- Disposition: keep-minimal

`registerDeferredReceiptWork` gives every scope hint a 30 s reconstruction interval: once the worker has scanned a hint, the same hint marked dirty again waits until the interval ends. Upstream's `notifyDeferredWakesForIssue` hints each saved wake of an issue by id (`{companyId, requestId}`) so that a cleared gate (a run reaching a terminal status, a lease released) delivers the wake at once. That interval also applied to the per-request hint. When the wake was reconsidered and refused while the gate still held (an earlier company or request hint), the release's company hint and request hint were both inside their intervals, and the wake stayed `deferred_issue_execution` for up to 30 s. This caused the 1-in-3 flake of "recovers a dependency wake after native audit cleanup into one continuation" in `deferred-execution-receipt-work.test.ts` (APP-3422), whose 15 s wait ran out. Running servers saw the same up-to-30 s delivery delay.

- The reconstruction interval is now `scope => scope?.requestId ? 0 : 30_000`. Company and `*` scans keep the 30 s bound. A request hint reads one row by primary key, and the scheduler's one-second minimum pass spacing still applies.
- The test's cleanup case now has the worker reconsider both the company scope and the request scope while the lease holds, before it releases the lease. Without the fix the case fails every time with the reported signature.

No schema change.

## Where it lives

`server/src/services/heartbeat/deferred-receipt-work.ts`: one changed option value and a comment in the options object `registerDeferredReceiptWork` passes to `registerScopedDeadlineWork`. `registerScopedDeadlineWork` already accepts a per-scope interval function; there is no seam outside the call site that chooses the interval. `server/src/__tests__/deferred-execution-receipt-work.test.ts`: one import and the pre-release reconsideration in the existing case, which needs the file's private fixtures and coordinator wiring.

## Lifecycle

This is a generic bug fix and nothing in it is xlab-specific, so it is to be offered upstream after merge. Drop this record (`drop-on-upstream`) when upstream exempts per-request hints from the reconstruction interval or delivers cleared wakes another way.

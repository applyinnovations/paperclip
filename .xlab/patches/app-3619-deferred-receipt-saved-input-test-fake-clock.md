# Saved-input resume test steps its idle deadlines on the fake clock

- Branch: `APP-3619-deferred-receipt-test-fake-clock` ([#306](https://github.com/applyinnovations/paperclip/pull/306))
- Upstream status: Not yet offered; test-only
- Disposition: keep-minimal

The `deferred-execution-receipt-work.test.ts` case "resumes saved conversation input only after its agent resume commits despite retired Chat off values" took 64-81 s against the file's 90 s `testTimeout`, and timed out under load (APP-3618). Timed per phase on `e71acfa25`, about 61 s of a 64 s run was waiting at wall speed on a `shouldAdvanceTime` fake clock:

- 30 s: the paused agent refuses the saved input, and the wake's `queuedCommentInterrupt` re-arms it at `updatedAt + 30 s` (`deferred-receipt-work.ts`). The test only waited for `nextWakeAt()` to clear.
- 31 s: a literal `setTimeout(…, 31_000)` for the "no statements across an idle reconstruction interval" check.

The case now steps the fake clock to each armed deadline and through the 31 s idle interval, with every assertion unchanged. The run that follows takes a legacy controller lease that expires on the database clock (`clock_timestamp() + 60 s`, armed as `expiresAt - Date.now()`). So the case starts its fake clock 30 s behind the database clock and ends about 31 s ahead, inside the lease. Moving `Date` back afterwards is not an option, because the scoped-deadline scheduler keeps `Date.now()` stamps in memory.

Result: the case runs in about 3.5 s (10/10 alone), and the full file runs in 190 s instead of 252 s, with no other case slower. Test-only, with no product change.

## Why `keep-minimal`

It changes one test case. Offer it upstream if upstream carries the same case, or drop this record when an upstream intake replaces the case.

Checkpoint `1aadbd1962a8`: upstream split the suite into a shared harness (`helpers/deferred-execution-receipt-harness.ts`) and part files. This case now lives in `deferred-execution-receipt-work-part-3.test.ts`, where the same clock stepping is applied through `ctx.coordinator`.

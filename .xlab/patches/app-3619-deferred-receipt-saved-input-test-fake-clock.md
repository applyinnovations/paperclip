# Deferred receipt tests step their idle deadlines on the fake clock

- Branch: `APP-3619-deferred-receipt-test-fake-clock` ([#306](https://github.com/applyinnovations/paperclip/pull/306)), `APP-3627-deferred-execution-receipt-work-step-the-fake-clock-through-the-executionwait-grace-in-three-paused-held-retry-` ([#432](https://github.com/applyinnovations/paperclip/pull/432))
- Upstream status: Not yet offered; test-only
- Disposition: keep-minimal

The `deferred-execution-receipt-work.test.ts` case "resumes saved conversation input only after its agent resume commits despite retired Chat off values" took 64-81 s against the file's 90 s `testTimeout`, and timed out under load (APP-3618). Timed per phase on `e71acfa25`, about 61 s of a 64 s run was waiting at wall speed on a `shouldAdvanceTime` fake clock:

- 30 s: the paused agent refuses the saved input, and the wake's `queuedCommentInterrupt` re-arms it at `updatedAt + 30 s` (`deferred-receipt-work.ts`). The test only waited for `nextWakeAt()` to clear.
- 31 s: a literal `setTimeout(…, 31_000)` for the "no statements across an idle reconstruction interval" check.

The case now steps the fake clock to each armed deadline and through the 31 s idle interval, with every assertion unchanged. The run that follows takes a legacy controller lease that expires on the database clock (`clock_timestamp() + 60 s`, armed as `expiresAt - Date.now()`). So the case starts its fake clock 30 s behind the database clock and ends about 31 s ahead, inside the lease. Moving `Date` back afterwards is not an option, because the scoped-deadline scheduler keeps `Date.now()` stamps in memory.

Result: the case runs in about 3.5 s (10/10 alone), and the full file runs in 190 s instead of 252 s, with no other case slower. Test-only, with no product change.

## Paused and held Retry cases (APP-3627)

Three more cases waited out the deferred Retry's `executionWait` grace (`updatedAt + 30 s`) at wall speed, about 30 s each (measured in APP-3623):

- "releases real paused agent Retry into exactly one saved process execution" and "keeps a conversation Retry behind agent pause while ignoring retired Chat off values": the paused agent's refusal touches the wake and re-arms the grace, so after `resumeAgent` the Retry waits for that deadline.
- "reactivates a held task Retry when the authorized subtree hold is released without wakeAgents": the case waits for the hold's grace re-check to go quiet before it releases the hold.

Those waits now step the fake clock to the armed deadline (`stepToNextWake`), and only while the Retry has no run yet. Each of the three cases starts 30 s behind the database clock (`behindDatabaseClock`), so the real process run sits at about 0 s against its lease. Every assertion is unchanged. The budget variants of the first case do not wait on the grace and are untouched.

## Why `keep-minimal`

It changes four test cases in one file. Offer it upstream if upstream carries the same cases, or drop this record when an upstream intake replaces them.

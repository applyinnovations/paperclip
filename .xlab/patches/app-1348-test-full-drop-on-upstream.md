# Two APP-1348 test fixes that upstream already supersedes

- Branch: `APP-1348-fix-test-full-failures-that-recur-across-runs-5-files-failed-in-mpg79-and-2d5zs` ([#176](https://github.com/applyinnovations/paperclip/pull/176))
- Upstream status: Superseded upstream on `master` (not in xlab's base `09e24dd12` yet): [paperclipai/paperclip#22880](https://github.com/paperclipai/paperclip/pull/22880) and [paperclipai/paperclip#22831](https://github.com/paperclipai/paperclip/pull/22831)
- Disposition: drop-on-upstream

These are test-only edits that keep `test-full` green until the next upstream checkpoint brings upstream's fixes. The other APP-1348 fixes are in `app-1348-test-full-recurring-failures.md`.

- `server/src/__tests__/deferred-execution-receipt-work.test.ts`: `finish()` steps the clock and settles real worker SQL on every attempt, under `waitForReal`'s 1 s default deadline. One attempt alone takes ~1.6 s. Both settle waits (`finish()` and C1) now get the same 15 s bound as their siblings. Upstream #22880 fixes the same failure ("dispatches task Retry past a repeatedly invalidated backlog") in `waitForReal` itself: an attempt that is already running when the deadline passes decides the result. **At intake:** take upstream's file and drop `SETTLE_TIMEOUT` and its two uses.
- `server/src/__tests__/heartbeat-runtime-services.test.ts`: the fixture adapter left the issue `in_review` with no reviewer, so review-path recovery queued a second run after every `execute()`. The adapter now closes the issue, `execute()` reopens it, and one warm dispatch in `beforeAll` keeps first-dispatch loading out of the first case. Upstream #22831 deletes this suite. **At intake:** accept the deletion; this edit then has nothing left to carry.

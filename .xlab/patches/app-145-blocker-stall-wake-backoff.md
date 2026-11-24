# Backport: stall wakes give up after 3 failed runs, and skip a waiter whose workspace hold refuses the run

- Branch: `APP-145-blocker-stall-wake-backoff` ([#85](https://github.com/applyinnovations/paperclip/pull/85))
- Upstream status: Upstream [#20273](https://github.com/paperclipai/paperclip/pull/20273) (`1004e5518`); drop at the intake that brings #20273
- Disposition: drop-on-upstream — the backport is upstream's commit unchanged; the fork follow-up for a broken workspace and refusal back-off is tracked in this file until it is offered upstream

Upstream [#20273](https://github.com/paperclipai/paperclip/pull/20273) (`1004e5518`), cherry-picked unchanged. Our base release retries a blocker-stall wake whose run failed setup every 10 minutes with no cap: APP-110, whose own worktree was broken, ran 59 failed setups in ten hours on 2026-11-23. Upstream retries failed runs of one stall with a doubling wait and stops after 3

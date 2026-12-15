# Start a fresh review after a pending card is withdrawn

- Branch: `APP-6967-reset-executionstate-when-a-stage-1-approval-card-is-withdrawn-to-in_progress-dirty_board_card_withdrawn`
- Upstream status: Not yet offered
- Disposition: upstream-pr

Direct issue updates can return work to an executor without a stage decision.
A pending stage left on that issue can route a new revision straight to a
later participant. Clear the pending cycle under the issue row lock when the
work returns to in_progress or todo. Keep explicit change requests and
completed decisions intact. Drop this patch when upstream handles direct
withdrawals in the issue service.

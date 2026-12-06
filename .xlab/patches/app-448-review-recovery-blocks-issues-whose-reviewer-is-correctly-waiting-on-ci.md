# A review participant can wait on CI with a monitor without dissolving the review stage

- Branch: `APP-448-review-recovery-blocks-issues-whose-reviewer-is-correctly-waiting-on-ci`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic review recovery fix

A reviewer that held approval until CI on a rebased head passed could not record that wait. `unblockDescriptor` needs `blocked`, and a `PATCH` with `executionPolicy: { monitor }` replaced the whole policy and removed the pending review stage. The run ended with no decision, and review-participant recovery blocked the issue for the board (APP-283). A body with only `monitor` now merges onto the stored policy, as the native `set_task_monitor` tool does. Recovery already treats a scheduled monitor as a live wait. The 422 for `unblockDescriptor` outside `blocked` now points an `in_review` caller at the monitor

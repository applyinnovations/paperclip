# Allow structured `request_changes` with no return assignee (APP-651 / APP-644)

- Branch: `APP-651-allow-structured-request-changes-with-no-return-assignee` ([#125](https://github.com/applyinnovations/paperclip/pull/125))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

Allows structured `request_changes` review decisions when an execution stage has no return assignee (and no issue creator fallback from APP-3503), recording the decision and returning the issue to unassigned `todo`, and preserves a `null` return assignee through review stage advances.

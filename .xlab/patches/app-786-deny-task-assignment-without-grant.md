# APP-738 / APP-786 / APP-816: Confine task assignment to assignment grants

- Branch: `APP-786-auth-agents-with-neither-assignment-grant-remain-default-open-for-unprotected-targets` ([#136](https://github.com/applyinnovations/paperclip/pull/136))
- Upstream status: Not yet offered; generic security fix, upstream candidate
- Disposition: upstream-pr

Confines `tasks:assign_scope`-only agents to their scope for every target
(APP-738), denies task assignment to standard agents holding neither
`tasks:assign` nor `tasks:assign_scope` (APP-786), and clarifies that creating
an unassigned task is not an assignment (APP-816). Supersedes #131.

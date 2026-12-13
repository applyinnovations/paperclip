# APP-738 / APP-786 / APP-816: Confine task assignment to assignment grants

- Disposition: upstreamable
- Upstream PR: none yet
- Internal PR: #136 (supersedes #131)
- Issue: APP-786

## Summary

Confines `tasks:assign_scope`-only agents to their scope for every target
(APP-738), denies task assignment to standard agents holding neither
`tasks:assign` nor `tasks:assign_scope` (APP-786), and clarifies that creating
an unassigned task is not an assignment (APP-816).

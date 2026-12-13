# APP-794: Confine project workspace writes to assignment grants

- Disposition: upstreamable
- Upstream PR: none yet
- Internal PR: #137
- Issue: APP-794

## Summary

Applies the assignment-grant confinement rule (`APP-786`) to
`project:write_workspace` endpoints so agents lacking `tasks:assign` or a
matching `tasks:assign_scope` grant cannot mutate project workspaces.

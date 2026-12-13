# APP-794: Confine project workspace writes to assignment grants

- Branch: `APP-794-auth-workspace-writes-bypass-assignment-grant-confinement` ([#137](https://github.com/applyinnovations/paperclip/pull/137))
- Upstream status: Not yet offered; generic security fix, upstream candidate
- Disposition: upstream-pr

Applies the assignment-grant confinement rule (`APP-786`) to
`project:write_workspace` endpoints so agents lacking `tasks:assign` or a
matching `tasks:assign_scope` grant cannot mutate project workspaces.

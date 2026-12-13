# APP-827: Log denied project workspace writes as a structured security event

- Branch: `APP-827-detection-log-and-alert-on-denied-project-workspace-writes` ([#139](https://github.com/applyinnovations/paperclip/pull/139))
- Upstream status: Not yet offered; generic security audit logging, upstream candidate
- Disposition: upstream-pr

Emits a structured security audit log event when `project:write_workspace` is
denied in `server/src/routes/projects.ts`, keeping header-supplied run IDs out
of the denial event.

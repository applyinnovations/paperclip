# APP-827: Log denied project workspace writes as a structured security event

- Disposition: upstreamable
- Upstream PR: none yet
- Internal PR: #139
- Issue: APP-827

## Summary

Emits a structured security audit log event when `project:write_workspace` is
denied in `server/src/routes/projects.ts`, keeping header-supplied run IDs out
of the denial event.

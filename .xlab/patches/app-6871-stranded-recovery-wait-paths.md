# Preserve waits after successful runs in stranded recovery

- Branch: `APP-6871-build-preserve-durable-wait-paths-under-budget-hard-stops-and-productive-continuation-child-routine-waits-in-st`
- Upstream status: Not yet offered
- Disposition: keep-minimal

A budget hard stop prevents new work. A successful run with a persisted
wait already has a path forward, so recovery can leave it waiting without
starting work or opening a Board action. This complements
`app-6592-paused-owner-keeps-waiting-issues-and-monitors.md` for owners
who remain available.

A productive run can still depend on an open child, an active routine or a
plugin. Check those paths before choosing a continuation or escalating a
repeat. Keep the guards in the existing recovery decisions until upstream
covers both cases. The assigned-work invariant tests exercise these waits
and the escalation paths for tasks with no wait.

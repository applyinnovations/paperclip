# Restore the local and nightly regression suite after the upstream intake

- Branch: `fix/restore-paperclip-test-suite`, `fix/qualification-f415a7f` ([#431](https://github.com/applyinnovations/paperclip/pull/431))
- Upstream status: Not yet offered
- Disposition: keep-minimal
- Review-by: 2027-03-14

The intake changed the contracts used by the test fixtures. Direct agent
inserts skip lifecycle grants. Grant assignment only to the actors that need
it, and keep the denial cases for scoped and protected targets. Check the
board-only stage removal lock, the separate delivery hand-back, and one
notice per failed run on a shared recovery action. Simulate usage probes
only for active providers. Keep host configuration and shell diagnostics
out of the sandbox fixtures. Wait for dispatch before removing the
approval fixture. Measure idle windows without scheduled usage and run
retention scans. Keep disk pressure out of the simulated idle clock. These
settings apply only to the maintenance test server.

Preserve agent-owned blocker routing from
`app-769-build-app-761-auto-wake-stranded-agent-owned-terminal-blockers-before-surfacing-blocker-attention.md`
(folded APP-2066 routing). Restore
cancelled-blocker notices, automatic wake suppression and pending human
review actions. Apply the same inbox eligibility before pagination and when
counting. Extend `app-2256-postgres-jit-off.md` (folded APP-2968 task search) to the candidate search
statement. Give each checkout of a shared database connection its requested
application name and clear the label before reuse. Let foreground workspace
preparation wait for its first project while holding the issue lock. Keep
the nonblocking rules for cleanup, nested project locks and reverse lock
ordering. Exercise both admission and cleanup on lock changes.

Keep token renewals separate when an MCP server changes its upstream or
OAuth configuration. Record the bulk usage endpoint in OpenAPI. Keep the
shared Claude login guard and distinguish an explicit provider 401 before
terminal cleanup from unrelated process deaths.

The test map covers the cross-module behaviour that changed-file selection
missed. Recheck these fixtures and remove superseded changes on intake.

The Dot Runner broker can return a pending receipt under load. The
integration test waits for the original write request to be rejected,
then waits for acceptance of the assignment before issuing dependent
tools. It checks each request by ID without repeating a mutation. Broker
changes now select this test through the CI test map.

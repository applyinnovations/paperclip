# Isolate Runner API retries and detect stalled tool calls

- Branch: `fix/runner-api-retry-isolation`
- Upstream status: Not yet offered
- Disposition: drop-on-upstream

On a busy worker the scripted Runner API test could spend more than ten
seconds completing several successful calls. Its retry created a new run ID
but reopened the previous run's durable state. The control plane correctly
rejected the mismatch.

Give each attempt a directory under the test server's temporary root. Refresh
the ten-second inactivity timer on each result. Keep the thirty-second limit
for the full test and require a completion notification. The runner continues
to enforce its identity checks.

Build the native runner when CI selects this suite so both receipt formats
run on clean workers. Select the suite for changes to its server fixture,
tool authority, runner transport and durable control plane.

## Native build prerequisite

The clean build exposed stale source anchors after the guide change in
`routines-coalesce-if-pending.md`. Refresh the two capability inventories and
their generated documentation. The skill headings and tool permissions
stay the same.

Run both source checks in the existing Node contract suite. Use Node's
test runner for runner package modules that import `node:test`. Vitest
excludes this suite. Changes to the referenced guides now check the
inventories without a Rust build. Changes to the runner package itself
still build the runner.

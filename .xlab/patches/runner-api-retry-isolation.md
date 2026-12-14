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

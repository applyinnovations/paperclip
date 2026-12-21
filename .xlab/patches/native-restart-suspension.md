# Isolate native restart handoff tests

- Branch: `APP-6981-fix-heartbeat-native-restart-suspension-test-ts-test-full-failure-and-native-restart-fixture-retry-collision-pa`
- Upstream status: Not yet offered
- Disposition: drop-on-upstream

The test simulated process exit by changing a PID while the old database
pool could still hold locks. A key-share lock on the run reproduces the
empty claim. Startup skips locked rows and schedules another scan. Give
the successor its own pool and close the old one before the claim check.
Cover both immediate takeover and a scan that defers on the locked row.

Retire the suite's running rows and remove its finalizations after each
case so the next orphan sweep cannot dispatch them. Include the issue UUID
in fixture identifiers so a retry can reuse the label. Select the suite
for changes to restart and recovery code.

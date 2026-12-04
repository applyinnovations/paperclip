# Wait for the credential receiver child to be ready before the lock-wait deadline

- Branch: `APP-2841-flaky-ci-test-app-253-again-ai-connections-receiver-process-dies-still-races-a-25-s-deadline-against-tsx-child-` ([#278](https://github.com/applyinnovations/paperclip/pull/278))
- Upstream status: Not yet offered
- Disposition: keep-minimal

`server/src/__tests__/ai-connections.test.ts` › "requires sign-in after the
receiver process dies with an exchanged but unsaved token" spawned
`helpers/quota-credential-process.ts` under tsx with `stdio: "ignore"` and
polled for the advisory-lock wait against a 25 s deadline that also covered
tsx's cold start of the helper's import graph. Under CI load that start alone
can take about 25 s, so the test failed at random in `test-affected`.

The helper now sends a fixed `"ready"` IPC message once its imports have
loaded. The test waits for that message (bounded only by the 120 s test
timeout), starts a 15 s lock-wait deadline after it, and captures the child's
stderr to show it only in the assertion messages when the test fails. The
helper's guarantee that no credential leaves the process is unchanged. This
is a test-only fix and suits upstream as-is.

Why `keep-minimal`: the race is inside upstream's own test body and its
spawned helper (`ai-connections.test.ts` and
`helpers/quota-credential-process.ts`, both present upstream). The fix is the
order of the test's own steps: wait for the child to be ready, then start the
deadline. A plugin, new file, env flag or adapter can't change that order, so
the edit can't move into a seam. It stays as small as possible: one
`process.send?.("ready")` line in the helper, plus the spawn, readiness wait
and stderr capture in that one test. Because it is generic, it is a candidate
for `upstream-pr`. The disposition changes to that only once an upstream PR
exists and `Upstream status:` links it.

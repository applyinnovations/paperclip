# Wait for the credential receiver child to be ready before the lock-wait deadline

- Branch: `APP-2841-flaky-ci-test-app-253-again-ai-connections-receiver-process-dies-still-races-a-25-s-deadline-against-tsx-child-` ([#278](https://github.com/applyinnovations/paperclip/pull/278))
- Upstream status: Not yet offered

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

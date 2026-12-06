# Accept antigravity_remote_runtime_ready in agent harness verification

- Branch: `board/APP-3958-accept-antigravity-remote-runtime-ready`
- Upstream status: Not yet offered
- Disposition: upstream-pr — generic remote Antigravity lifecycle verification bug fix

`probeAntigravityExecutionTarget` intentionally skips sending a hello prompt in remote sandboxes and returns `status: "warn"` with `code: "antigravity_remote_runtime_ready"` (`level: "warn"`). Without recognizing this check in `assertHarnessTestPassed` (`server/src/services/agent-harness-verification.ts`), remote-sandbox Antigravity agents always fail lifecycle verification with `harness_test_failed`.

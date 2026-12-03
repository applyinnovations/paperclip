# Test-full fixes for xlab `3d66a048` (APP-1347)

- Branch: `APP-1347-fix-test-full-regressions-on-xlab-3d66a048-response-shape-and-new-failures-6-files` ([#202](https://github.com/applyinnovations/paperclip/pull/202))
- Upstream status: CI environment part fork-only; the upstream test fixes (time-bomb, warm-up, wait budgets) are generic upstream candidates, not yet offered
- Disposition: keep-minimal

Six files failed `test-full` on `3d66a048`. The fixes are test-side only, with no product change:

- `issue-activity-events-routes`: the mock `svc.update` now strips `actorRunHandsOffIssue`. That is the internal actor field the APP-760 change (`7b363eba3`) passes to the service, and the real service never returns it.
- `ConnectClientDialog`: the token fixture expired at a hard-coded 2026-12-01, so the dialog correctly hid it. The expiry is now relative to the current time.
- `agent-adapter-validation-routes` and `issue-activity-events-routes`: the one-time routes transform runs in a `beforeAll` (120 s) instead of using the first test's 15 s budget, which it exceeded on the serialized shard (28.7 s).
- `heartbeat-responsible-user-invariant`: `waitForRun` waits on a 20 s deadline instead of 80 x 50 ms, the two waits for the adapter to start get 20 s instead of 5 s, and tests get 90 s. The file ran 149 s on `test-affected` (31 s alone).
- `workspace-recovery-admission`: the queued-reset repair gets 20 s (tests 60 s). This and the previous one both timed out on the loaded general shard.
- `.xlab/ci.sh` links `/bin/bash` on the nixos/nix image, which has only `/bin/sh`. The `execution-target-sandbox` run-log stdin fixture spawns `/bin/bash`.

## Footprint (`keep-minimal`)

| File | Kind | Why it stays |
| --- | --- | --- |
| `.xlab/ci.sh` | fork-only | One guarded `ln -s` in the FHS CI block |
| `server/src/__tests__/issue-activity-events-routes.test.ts` | upstream test | Mock contract for the fork's `actorRunHandsOffIssue` field, plus import warm-up; drop the mock line if APP-760 goes upstream or is dropped |
| `server/src/__tests__/agent-adapter-validation-routes.test.ts`, `heartbeat-responsible-user-invariant.test.ts`, `server/src/services/workspace-recovery-admission.test.ts`, `ui/src/pages/apps/gateways/ConnectClientDialog.test.tsx` | upstream test | Generic timing and fixture fixes; drop on intake if upstream fixes them |

## Checkpoint `f91e05406d0c` (APP-1766)

- `ConnectClientDialog.test.tsx` was deleted upstream (#22831, soak-suite pruning), so the fixture fix went with it.
- `issue-activity-events-routes`: upstream now loads the routes once in its own `beforeAll` (30 s). Ours keeps that hook and only raises its budget to 120 s, the time the serialized fork shard needs. The `actorRunHandsOffIssue` mock line stays while `app-765` is carried.

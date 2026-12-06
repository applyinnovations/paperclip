# Don't start a legacy provider once server shutdown has begun

- Branch: `APP-2043-runs-started-during-a-paperclip-server-rollout-silently-lose-all-mcp-tools` ([#248](https://github.com/applyinnovations/paperclip/pull/248))
- Upstream status: Not yet offered; generic bug fix, upstream candidate
- Disposition: keep-minimal

Shutdown closes run admission and the HTTP listener first. A run admitted before that can still be preparing, for example waiting for its sandbox. If its provider started after the listener closed, the agent's MCP clients found no Paperclip server at startup, so the agent ran with no Paperclip, Kubernetes or Grafana tools and reported false "access removed" blockers. On one replica with `Recreate`, this happened on every server rollout. Now, once `isProcessRunAdmissionClosed()` is true, such a run is held and never dispatched. It is checked twice: before dispatch admission, so no budget is reserved, and again at actual adapter entry inside the dispatch gate's callback, because admission can wait on accounting locks while shutdown begins. When the second check holds the run, it marks the handed-off reservation as provider work that never started (`accountingProviderWorkStarted: false`), so cost accounting releases it. It logs `[paperclip] Server is shutting down; the agent was not started.` to the run's stderr. The graceful shutdown drain then interrupts it and enqueues its retry, or the next server recovers it. The hold rejects as soon as the run's execution signal aborts or the run is no longer `running`, so shutdown never waits on it. No schema or API change.

## Where it lives

- `server/src/services/heartbeat/shutdown-dispatch-hold.ts`: the hold (new file).
- `server/src/services/heartbeat/shutdown-dispatch-hold.test.ts`: unit tests (new file).
- `server/src/services/heartbeat/runtime-execution.ts`: two imports, one awaited call just before `dispatchWithTiming`, and one guard at the top of its dispatch callback.
- `server/src/services/heartbeat/runtime-execution.test.ts`: two added regression cases (shutdown before dispatch, and shutdown while dispatch admission is pending).
- `doc/heartbeat-internals.md`: one paragraph. At the `master@f91e05406d0c` checkpoint (APP-1766) it moved there from `doc/DEVELOPING.md`, because upstream moved the surrounding heartbeat notes to that file.

## Why keep-minimal and not a seam

It is already a seam: the logic is in its own file and upstream code changes by one call and one guard at the dispatch boundary. It uses upstream's existing run-admission state (`run-admission.ts`), so it needs no fork-only plumbing. Offer it upstream as is; drop this record when upstream stops dispatching providers after run admission closes.

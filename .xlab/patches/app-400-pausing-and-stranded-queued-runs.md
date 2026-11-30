# Unblock `pausing` on settled pre-lease cancelled runs & already-gone sandboxes; supersede stale queued wakes on transition/reassignment (APP-400)

- Branch: `fix/APP-400-pausing-and-stranded-queued-runs`
- Upstream status: Not yet offered; generic, upstream candidate

`agentExecutionsHaveStopped` kept conversation-adapter agents trapped in `pausing` forever on historical `executionStage='settled'` pre-lease cancelled runs (`workspace_busy`), and stop-only `pending_cleanup` leases on Kubernetes pods that were already gone looped forever throwing `Workspace export recovery requires verified stop-only cleanup`. Also, transitioning/reassigning an issue left a never-started `queued` `issue_reopened_via_comment` run stranded so `enqueueWakeup`'s legacy lookup re-stamped `executionRunId` and deferred every future wakeup (`issue_execution_deferred`). Settled PID-less legacy runs no longer block stop verification, Kubernetes exposes read-only `onEnvironmentInspectLease` so already-destroyed sandboxes settle stop-only cleanup cleanly, and superseded `queued` runs are atomically cancelled on issue transition/reassignment and wakeup admission. No schema change

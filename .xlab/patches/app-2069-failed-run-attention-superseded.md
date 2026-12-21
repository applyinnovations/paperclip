# Drop `failed_run` attention for terminal or superseded issues (APP-2069)

- Branch: `APP-2069-drop-failed-run-attention-for-terminal-or-superseded-issues` ([#232](https://github.com/applyinnovations/paperclip/pull/232))
- Upstream status: Partially landed upstream (terminal issue exclusion via `excludeClosedIssues` in `attention-exhausted-runs.ts`); cross-agent `succeeded` supersession carried here as a 1-line addition in `listFailedRunBatchWithNewerRun`.
- Disposition: upstream-pr

In `server/src/services/attention-source-eligibility.ts`, `listFailedRunBatchWithNewerRun` also treats a newer `succeeded` run on the same issue by any agent (not only the same agent) as superseding an earlier exhausted failed run across both `/attention` and `attention-retention`.

Checkpoint `1aadbd1962a8`: upstream folded the failed-run eligibility probes into one keyed lateral probe (`listKeyedFailedRunsWithNewerRun`). The fork addition is the agent filter `(agent_id = probe.agent_id or status = 'succeeded')` on its native and legacy sub-probes. The regression case moved with upstream's tests to `server/src/__tests__/attention-service-failed-runs.test.ts`.

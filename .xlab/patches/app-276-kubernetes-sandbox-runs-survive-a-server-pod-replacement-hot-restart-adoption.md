# Hot restart drains runs it cannot adopt (`drainReason: "non_adoptable_run"`)

- Branch: `APP-276-kubernetes-sandbox-runs-survive-a-server-pod-replacement-hot-restart-adoption`
- Upstream status: Not yet offered; generic, upstream candidate

A hot-restart marker made the old server skip the shutdown drain for every run except ACP ones, but startup can adopt only a run with a local process identity. A `claude_local`/`codex_local` run on a sandbox target (all our Kubernetes runs) has none, so it would have been reported lost and failed as `process_lost` with no retry, and its sandbox released: worse than the drain to `server_shutdown_interrupted` and a retry we get today. The old server now drains such runs to retry and leaves adoptable ones running. Prerequisite for hot-restart deploys (APP-275); adoption of Kubernetes runs themselves needs the native runner (see APP-276)

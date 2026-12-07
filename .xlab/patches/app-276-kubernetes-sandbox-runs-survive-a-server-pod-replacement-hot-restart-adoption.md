# Hot restart drains runs it cannot adopt (`drainReason: "non_adoptable_run"`)

- Branch: `APP-276-kubernetes-sandbox-runs-survive-a-server-pod-replacement-hot-restart-adoption`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic hot-restart adoption for any Kubernetes-backed install

A hot-restart marker made the old server skip the shutdown drain for every run except ACP ones, but startup can adopt only a run with a local process identity. A `claude_local`/`codex_local` run on a sandbox target (all our Kubernetes runs) has none, so it would have been reported lost and failed as `process_lost` with no retry, and its sandbox released: worse than the drain to `server_shutdown_interrupted` and a retry we get today. The old server now drains such runs to retry and leaves adoptable ones running. Prerequisite for hot-restart deploys (APP-275); adoption of Kubernetes runs themselves needs the native runner (see APP-276)

## Checkpoint `f91e05406d0c` (APP-1766)

Upstream split `doc/DEVELOPING.md` (#21670). The note on draining runs with no process identity (`non_adoptable_run`) now lives in `doc/hot-restart-deploys.md`.

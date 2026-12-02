# A short environment provider outage re-queues the run instead of failing it

- Branch: `APP-1577-paperclip-a-1-2-minute-api-server-restart-fails-sandbox-runs-and-puts-the-agent-in-error` ([#188](https://github.com/applyinnovations/paperclip/pull/188))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

xlab has one Kubernetes API server, so every Kubernetes upgrade or API server config apply stops it for a minute or two. On 2026-12-01 (APP-1564) that failed 8 sandbox runs before any agent work and put the Verifier in `error`: lease and sandbox-create got `ECONNREFUSED` on 10.96.0.1:443, the 2-retry/90 s bootstrap budget ran out, and a readiness wait cut by the second stop surfaced as an opaque `setup_failed`.

A provider refusal before agent work now waits in its own uncharged `environment_provider_wait` lane (10 × 30 s). The agent stays idle while a wait is scheduled and goes to `error` only on exhaustion. Each wait is counted on `/metrics` (`paperclip_environment_provider_unavailable_total`, extending `app-195-process-metrics.md`), logged and added to the run timeline. The Kubernetes provider keeps polling a Sandbox through API unavailability within `podStartTimeoutSec`, and a failed ready-plus-release keeps the errno on its cause so the host classifies it. No schema migration.

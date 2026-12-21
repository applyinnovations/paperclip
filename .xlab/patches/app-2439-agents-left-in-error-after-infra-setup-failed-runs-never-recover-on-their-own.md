# Keep an agent invokable when its environment lease is refused before dispatch

- Branch: `APP-2439-agents-left-in-error-after-infra-setup_failed-runs-never-recover-on-their-own` ([#263](https://github.com/applyinnovations/paperclip/pull/263))
- Upstream status: Not yet offered; generic bug fix, upstream candidate
- Disposition: keep-minimal

A run whose environment lease was refused before any adapter or provider work started (for example a Kubernetes Sandbox that never reached Ready) moved its agent to `error`. Auto-wake, native runner authority, case handoffs and chat delivery all skip errored agents, so a platform outage left agents stranded until a board user reset them. `failRunSetup` now keeps the agent `idle` for a pre-dispatch `lease_acquire_failed` refusal. The failed run still records `setup_failed` and its message. Configuration-incomplete refusals and failures after provider dispatch still set `error`. No schema or API change.

## Where it lives

- `server/src/services/environment-run-orchestrator.ts`: an appended `findEnvironmentLeaseAcquireFailure` helper that finds the refusal through error wrappers.
- `server/src/services/heartbeat/run-completion.ts`: one flag in `failRunSetup`, ORed into the existing `keepIdleOnFailure` argument.
- `server/src/services/heartbeat/run-completion.test.ts`: one appended regression case (5 consecutive Ready-timeout refusals keep the agent idle and auto-wake eligible; an after-dispatch control still ends in `error`).

## Why keep-minimal and not a seam

It is a bug fix in upstream's setup-failure path, reusing its existing `keepIdleOnFailure` switch next to the other pre-dispatch cases that already keep the agent idle. A seam would add more fork surface than the one flag. Offer it upstream as is; drop this record when upstream carries an equivalent fix.

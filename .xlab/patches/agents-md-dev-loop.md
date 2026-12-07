# Document mandatory local dev loop and forbid bare pnpm test in agent sandboxes

- Branch: `feat/APP-3472-local-pr-check-loop`
- Upstream status: Fork-only, never upstreamed (generic sandbox guidance; keep minimal)
- Disposition: keep-minimal

Adds a concise, generic subsection to `AGENTS.md` forbidding bare `pnpm test`
in agent sandboxes, documenting the tight local loop (`test <file>` ->
`pr-check` -> `retry-failed` -> final `pr-check` -> push once), and requiring
`dev.sh pr-check` to run in the foreground as its own shell call with
`timeout 590` and log redirection (never chained after `git commit`, single
concurrent run, exit-`124` background retry without ending the turn) so agents
stop losing results or burning CI cycles. Full `.xlab/dev.sh` commands and
cache paths stay in `.xlab/README.md` so `AGENTS.md` contains no
deployment-specific names.

# Document mandatory local dev loop and forbid bare pnpm test in agent sandboxes

- Branch: `feat/APP-3472-local-pr-check-loop`
- Upstream status: Fork-only, never upstreamed (generic sandbox guidance; keep minimal)
- Disposition: keep-minimal

Adds a concise, generic subsection to `AGENTS.md` forbidding bare `pnpm test`
in agent sandboxes and documenting the tight local loop (`test <file>` ->
`pr-check` -> `retry-failed` -> final `pr-check` -> push once) so agents stop
burning CI cycles on push-and-pray iterations. Full `.xlab/dev.sh` commands and
cache paths stay in `.xlab/README.md` so `AGENTS.md` contains no
deployment-specific names.

# Typecheck in agent sandboxes: one tsc thread under a small cgroup limit, `AGENTS.md` rules

- Branch: `APP-223-agent-sandboxes-oom-at-4gi-on-a-paperclip-server-typecheck-measure-and-set-the-limit`
- Upstream status: Not yet offered

Agents ran `tsc` on the whole server program (more than 8 GiB) or the layered server typecheck at the default checkers (3.4 GiB in its first layer) in 4 GiB sandboxes. The sandbox cgroup kills as a group, so each OOM took the agent with it and Paperclip retried into the same kill: 18 runs lost on 22-24 Nov 2026 (APP-223). `scripts/run-tsc.mjs` now uses `--singleThreaded` when the cgroup memory limit is below 16 GiB (APP-226: the 8 GiB sandbox limit from deployments#391 had turned it off; one thread peaks at about 3.7 GiB there), and `AGENTS.md` says which typecheck to run in a sandbox

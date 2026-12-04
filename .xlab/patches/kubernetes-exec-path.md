# Kubernetes exec keeps a sandbox-built PATH

- Branch: `fix/kubernetes-exec-path`
- Upstream status: Offered upstream: [paperclipai/paperclip#22586](https://github.com/paperclipai/paperclip/pull/22586) (2026-11-23)

The provider dropped every caller `PATH`, so the GitHub operation launchers (which the run puts first on a sandbox-derived PATH) never reached the agent's shell, and `git`/`gh` ran without the company App's credentials. Now only the orchestrator's own PATH is dropped; any other is prepended to the image's PATH

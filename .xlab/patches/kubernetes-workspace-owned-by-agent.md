# Sandbox workspace owned by the agent user

- Branch: `fix/kubernetes-workspace-owned-by-agent`
- Upstream status: Offered upstream: [paperclipai/paperclip#22590](https://github.com/paperclipai/paperclip/pull/22590) (2026-11-23)
- Disposition: upstream-pr — offered as paperclipai/paperclip#22590 (open at f91e05406d0c)

The kubelet creates the `/workspace` emptyDir owned by root, so Git refused every project checkout at its root ("detected dubious ownership") and runs with a project workspace failed in the git-sync step. A Sandbox lease now works in `/workspace/paperclip-workspace`, created by the agent user at realize time (as Daytona does); the run's Git launchers ignore system/global config, so a `safe.directory` exception could not fix it

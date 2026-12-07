# Sandbox workspace owned by the agent user

- Branch: `fix/kubernetes-workspace-owned-by-agent`
- Upstream status: Offered upstream: [paperclipai/paperclip#22590](https://github.com/paperclipai/paperclip/pull/22590) (2026-11-23)
- Disposition: upstream-pr — offered as paperclipai/paperclip#22590 (open at f91e05406d0c)

The kubelet creates the `/workspace` emptyDir owned by root, so Git refused every project checkout at its root ("detected dubious ownership") and runs with a project workspace failed in the git-sync step. A Sandbox lease now works in `/workspace/paperclip-workspace`, created by the agent user at realize time (as Daytona does); the run's Git launchers ignore system/global config, so a `safe.directory` exception could not fix it.

Follow-up (`APP-4369`): kubelet mounts `/workspace` with `fsGroup: 1000` (`02777`), so a plain `mkdir -p` inherited the setgid bit onto `/workspace/paperclip-workspace` and every subdirectory created inside it, causing `preserveSourceEntries` `syncOut` (`file-sync.ts`) to fail with `Kubernetes syncOut source preservation does not support special mode bits`. `createAgentWorkspaceDir` now clears `g-s` on the workspace root (`mkdir -p "$1" && chmod g-s "$1"`) without relaxing special-mode validation in `file-sync.ts`.

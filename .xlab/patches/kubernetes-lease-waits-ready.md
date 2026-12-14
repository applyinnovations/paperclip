# Sandbox lease waits for its pod on a start-up budget (`podStartTimeoutSec`)

- Branch: `fix/kubernetes-lease-waits-ready`
- Upstream status: Offered upstream: [paperclipai/paperclip#22588](https://github.com/paperclipai/paperclip/pull/22588) (2026-11-23; open at `83655e086ff5`, alongside `#23500`)
- Disposition: upstream-pr — offered as paperclipai/paperclip#22588 (open at 83655e086ff5)

`execute` waited for the pod inside the command's own timeout, so the 15 s setup Git-context probe failed (`Could not read execution-target Git context`) whenever the node had to pull the runtime image. `acquireLease` now waits for Ready on its own budget (default 300 s) and releases a Sandbox that never gets there

## Checkpoint `83655e086ff5` review (APP-5370)

Upstream PR `#22588` and issue `#23500` remain `OPEN` at checkpoint `83655e086ff5`. Keeping `upstream-pr`; no sandbox-boundary replacement.

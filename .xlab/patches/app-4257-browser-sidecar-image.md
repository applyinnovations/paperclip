# Browser sidecar image: pinned Playwright server + chromium-headless-shell (`paperclip-browser-sidecar`)

- Branch: `APP-4257-browser-sidecar-image-playwright-server-chromium-headless-shell-paperclip-browser-sidecar`
- Upstream status: Not yet offered; generic, to be offered upstream after merge
- Disposition: upstream-pr

B1 of the agent browser design (APP-1574, RFC revision 3, Option 1b, approved by the Board on 2026-12-06). Opt-in agent pods run a second container, `browser`, from this image. It holds the only browser in the pod and runs as uid 1001, with no workspace, secrets or agent environment.

Placement: all new files, so nothing upstream conflicts at an intake.

- `docker/browser-sidecar/` holds the image: its Dockerfile with the version pins, its own bake file, the build-time pin check, a placeholder supervisor (the B3 slot), the smoke and measurement scripts, and the README with the patch SLA.
- No upstream file is edited. Where the image is published is waiting on the CTO (APP-1574): the issue named `.github/workflows/agent-runtime-images.yml`, which does not run in this fork.
- The agent-runtime images and their bake file are untouched.

Nothing in the change is specific to this deployment. The registry follows the `REGISTRY` bake variable, so upstream could carry the image as it is.

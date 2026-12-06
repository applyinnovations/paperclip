# paperclip-browser-sidecar

The container image that opt-in agent pods run as a second container,
`browser`. It holds the only browser in the pod. The agent container ships no
Chromium and reaches this one through Playwright `connect()` over loopback.

## Contents

- **Playwright server**: `playwright-core` at `/opt/paperclip-browser/node_modules`,
  run by Node.js 24 (`/usr/local/bin/node`, the binary only; no npm).
- **`chromium-headless-shell`** at `/opt/paperclip-browser/browsers`
  (`PLAYWRIGHT_BROWSERS_PATH`). There is no headed Chromium, Firefox or WebKit.
- The shared libraries the headless shell needs, from the list Playwright
  installs for Debian 12.
- **Fonts** for readable screenshots: Liberation (Latin metric-compatible),
  GNU FreeFont, IPA Gothic (Japanese), WenQuanYi Zen Hei (Chinese), TLWG Loma
  (Thai) and Noto Color Emoji. The fontconfig cache is built into the image.
- **tini** as PID 1 and a **placeholder supervisor** as its child.
- `/opt/paperclip-browser/versions.json`: the Playwright, Chromium and Node
  versions in the image. The OCI labels `ai.paperclip.browser.playwright-version`
  and `ai.paperclip.browser.chromium-version` carry the same pins.

## Runtime contract

| | |
| --- | --- |
| User | `browser`, uid/gid **1001**. The agent is uid 1000. |
| Root filesystem | Read-only. Every write goes to `/tmp` or `/run/paperclip-browser`. |
| `/tmp` | The sidecar's own emptyDir: `HOME`, `TMPDIR` and the XDG cache, config and data dirs, plus browser profiles, downloads and crash dumps. |
| `/run/paperclip-browser` | The small emptyDir shared with the agent container, which mounts it read-only. The sidecar writes the connect endpoint here (B3). The placeholder writes `status.json` (`{"state":"placeholder","endpoint":null,…}`). |
| `/dev/shm` | Optional. Without it, Chromium runs with `--disable-dev-shm-usage`. |
| Entrypoint | `tini -- node /opt/paperclip-browser/supervisor/index.mjs` |
| Capabilities | None needed. Runs with `drop: [ALL]`, no privilege escalation and RuntimeDefault seccomp. Chromium runs with `--no-sandbox` because its own sandbox cannot start here. |

## The supervisor slot (B3)

`supervisor/index.mjs` is a placeholder. It deliberately starts no browser and
opens no port. A Playwright endpoint on the pod's loopback, without the guard
proxy and the connect relay in front of it, would give pages and clients an
unfiltered browser. The placeholder logs its start, writes `status.json`, idles,
and exits 0 on SIGTERM.

B3 replaces `supervisor/` with the real supervisor and adds the connect relay
and the guard proxy as sibling directories under `/opt/paperclip-browser/`
(for example `relay/` and `guard/`). The entrypoint command stays the same, so
B3 needs no pod-spec change.

## Version pins

All pins live at the top of the [`Dockerfile`](Dockerfile):

| Pin | What it fixes |
| --- | --- |
| `PLAYWRIGHT_VERSION` | `playwright-core` from npm, exact version. |
| `CHROMIUM_VERSION` | The `chromium-headless-shell` build. Each Playwright release ships exactly one Chromium build, named in its `browsers.json`. `build/verify-pins.mjs` fails the build unless this pin matches that build, so a bump always states the Chromium it brings in. |
| `NODE_IMAGE`, `DEBIAN_IMAGE` | Base images, by tag and digest. |

To bump Chromium, set `PLAYWRIGHT_VERSION` to the release that ships it and
`CHROMIUM_VERSION` to the `browserVersion` the build error (or that release's
`browsers.json`) reports.

The base is Debian 12 (bookworm), not 13. On Debian 13, `libgbm1` depends on
`mesa-libgallium`, which pulls in `libllvm19` and `libz3` (about 190 MiB). The
headless shell runs with `--disable-gpu` and never loads them, but they alone
would break the size budget. Revisit when Debian 13 splits that dependency, or
before Debian 12 LTS ends (June 2028).

## Patch SLA

Chromium is this image's attack surface: it renders untrusted web content
without its own sandbox.

- **High and Critical Chrome security fixes are rebuilt and released within
  14 days** of the Chrome stable release that carries them. The clock starts
  at the Chrome Releases announcement. It stops when a sidecar image with a
  Playwright release that contains the fix is published, with its digest.
- If no Playwright stable release carries the fix within that window, take the
  fixed `chromium-headless-shell` build from a Playwright pre-release
  (`next`/beta) for that bump and record why in the PR.
- Medium and Low fixes ride the next regular Playwright bump.
- Debian package fixes arrive with every rebuild, because the build runs
  `apt-get update`. Bump `DEBIAN_IMAGE` and `NODE_IMAGE` with the same change.

**Owner:** the **Dependency Manager** watches Chrome security releases and
Playwright releases, opens the bump (the `PLAYWRIGHT_VERSION` and
`CHROMIUM_VERSION` lines), and sees it through to a published image within the
SLA. Deployment then rolls the new digest out.

## Build, measure, publish

```bash
docker buildx bake -f docker/browser-sidecar/buildx-bake.hcl --load
docker/browser-sidecar/measure.sh ghcr.io/paperclipai/paperclip-browser-sidecar:dev
```

`measure.sh` enforces the budget and records cold start:

- **Size gate:** it fails if the uncompressed image is over **700 MB**
  (`MAX_IMAGE_BYTES`).
- **Smoke test:** it runs `bin/smoke.mjs` under the pod's security context:
  uid 1001, read-only root, tmpfs `/tmp` and `/run/paperclip-browser`, no
  capabilities, no network. The smoke test starts the Playwright server,
  connects, and screenshots `about:blank` and a static page. It fails if the
  page renders blank, for example when fonts are missing.
- **Supervisor check:** it confirms the placeholder supervisor stays up and
  exits 0 on SIGTERM.

It prints a Markdown table of the timings.

A publishing pipeline builds the bake target, runs `measure.sh` before it
pushes, publishes `paperclip-browser-sidecar:<version>` and records the digest.
Like the agent-runtime images, the image is `linux/amd64` only, and the
registry follows the `REGISTRY` bake variable.

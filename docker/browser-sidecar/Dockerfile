# syntax=docker/dockerfile:1.6
#
# paperclip-browser-sidecar: the second container (`browser`) that opt-in agent
# pods run. It holds the only browser in the pod: a pinned Playwright server
# (playwright-core) and Chromium's `chromium-headless-shell`, plus fonts. It
# runs as uid 1001 (the agent is uid 1000), with no workspace, secrets or agent
# environment. See README.md next to this file.
#
# ---------------------------------------------------------------------------
# Version pins: the only place they live. A Playwright bump changes
# PLAYWRIGHT_VERSION; Playwright ships exactly one Chromium build, and the
# build fails unless CHROMIUM_VERSION names that build, so the bump states
# the Chromium it brings in. Base images are pinned by digest.
# ---------------------------------------------------------------------------
ARG PLAYWRIGHT_VERSION=1.65.2
ARG CHROMIUM_VERSION=159.0.8154.6
ARG NODE_IMAGE=node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
ARG DEBIAN_IMAGE=debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

# ---------- Stage 1: fetch playwright-core and chromium-headless-shell ----------
FROM ${NODE_IMAGE} AS playwright
ARG PLAYWRIGHT_VERSION
ARG CHROMIUM_VERSION
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/paperclip-browser/browsers
WORKDIR /opt/paperclip-browser
# npm verifies the registry's sha512 for the exact version. verify-pins.mjs
# fails the build unless CHROMIUM_VERSION matches the build this Playwright
# release ships. Playwright then downloads that build: headless shell only (no
# headed Chromium, Firefox or WebKit).
COPY docker/browser-sidecar/build/verify-pins.mjs /tmp/verify-pins.mjs
RUN npm install --no-audit --no-fund --no-save --omit=dev \
      "playwright-core@${PLAYWRIGHT_VERSION}" \
    && node /tmp/verify-pins.mjs node_modules/playwright-core versions.json \
    && node node_modules/playwright-core/cli.js install --only-shell chromium \
    && rm -rf /root/.npm package.json package-lock.json /tmp/verify-pins.mjs

# ---------- Stage 2: runtime ----------
FROM ${DEBIAN_IMAGE} AS runtime
ARG PLAYWRIGHT_VERSION
ARG CHROMIUM_VERSION

# Chromium's shared libraries are the list Playwright installs for debian12
# (`playwright install-deps chromium`), without its xvfb and X font tooling,
# which a headless shell does not use. Debian 12, not 13: trixie's libgbm1
# depends on mesa-libgallium, which pulls in libllvm19 and libz3 (about
# 190 MiB) that a --disable-gpu headless shell never loads, and that alone
# would break the 700 MB budget (README.md). Fonts cover Latin, CJK, Thai and
# emoji so screenshots are readable; fontconfig's cache is built here because
# the root filesystem is read-only at run time. tini is PID 1 so the
# supervisor gets signals and orphaned Chromium processes are reaped.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 \
      libcairo2 libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 \
      libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 \
      libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
      fontconfig libfontconfig1 libfreetype6 \
      fonts-liberation fonts-noto-color-emoji fonts-ipafont-gothic \
      fonts-wqy-zenhei fonts-tlwg-loma-otf fonts-freefont-ttf \
      tini \
    && fc-cache -f \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /var/log/* \
    && groupadd -g 1001 browser \
    && useradd -u 1001 -g 1001 -M -d /tmp -s /usr/sbin/nologin browser \
    && install -d -o 1001 -g 1001 -m 0750 /run/paperclip-browser

COPY --from=playwright /usr/local/bin/node /usr/local/bin/node
COPY --from=playwright /opt/paperclip-browser /opt/paperclip-browser
# Supervisor slot. B3 replaces supervisor/ with the supervisor, the connect
# relay and the guard proxy (sibling directories under /opt/paperclip-browser);
# the entrypoint below stays the same.
COPY docker/browser-sidecar/supervisor/ /opt/paperclip-browser/supervisor/
COPY docker/browser-sidecar/bin/ /opt/paperclip-browser/bin/

# Read-only root filesystem: every write goes to /tmp (the sidecar's own
# emptyDir: profiles, downloads, crash dumps, caches) or /run/paperclip-browser
# (the emptyDir shared read-only with the agent container).
ENV HOME=/tmp \
    TMPDIR=/tmp \
    XDG_CACHE_HOME=/tmp/.cache \
    XDG_CONFIG_HOME=/tmp/.config \
    XDG_DATA_HOME=/tmp/.local/share \
    PLAYWRIGHT_BROWSERS_PATH=/opt/paperclip-browser/browsers \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PAPERCLIP_BROWSER_RUN_DIR=/run/paperclip-browser

LABEL org.opencontainers.image.title="paperclip-browser-sidecar" \
      org.opencontainers.image.description="Pinned Playwright server and chromium-headless-shell for the per-pod agent browser sidecar" \
      ai.paperclip.browser.playwright-version="${PLAYWRIGHT_VERSION}" \
      ai.paperclip.browser.chromium-version="${CHROMIUM_VERSION}"

USER 1001:1001
WORKDIR /tmp
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/node", "/opt/paperclip-browser/supervisor/index.mjs"]

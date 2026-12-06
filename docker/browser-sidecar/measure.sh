#!/usr/bin/env bash
# Size gate and cold-start measurement for a locally loaded
# paperclip-browser-sidecar image:
#
#   docker buildx bake -f docker/browser-sidecar/buildx-bake.hcl --load
#   docker/browser-sidecar/measure.sh ghcr.io/paperclipai/paperclip-browser-sidecar:dev
#
# 1. Fails if the uncompressed image size exceeds MAX_IMAGE_BYTES (default
#    700 MB, the RFC gate).
# 2. Runs bin/smoke.mjs with the pod's security context: uid 1001, read-only
#    root filesystem, /tmp and /run/paperclip-browser as tmpfs, all
#    capabilities dropped, no privilege escalation. It reports milliseconds
#    from node start to the first screenshot of about:blank and of a static
#    page; this script adds the wall time of the whole `docker run`.
# 3. Starts the image's own entrypoint (the placeholder supervisor) the same
#    way and checks that it stays up and exits on SIGTERM.
#
# Prints a Markdown summary on stdout (append it to $GITHUB_STEP_SUMMARY in CI).
set -euo pipefail

image="${1:?usage: measure.sh <image>}"
max_bytes="${MAX_IMAGE_BYTES:-700000000}"
runs="${SMOKE_RUNS:-3}"

# shellcheck disable=SC2054 # the commas are tmpfs mount options
secure_flags=(
  --user 1001:1001
  --read-only
  --tmpfs /tmp:rw,nosuid,nodev,size=1g
  --tmpfs /run/paperclip-browser:rw,nosuid,nodev,size=8m,uid=1001,gid=1001
  --cap-drop ALL
  --security-opt no-new-privileges
  --network none
)
secure_run=(docker run --rm "${secure_flags[@]}")

size_bytes="$(docker image inspect --format '{{.Size}}' "$image")"
size_mb="$(awk -v b="$size_bytes" 'BEGIN { printf "%.0f", b / 1000000 }')"

echo "## paperclip-browser-sidecar measurements"
echo
echo "- Image: \`$image\`"
echo "- Uncompressed size: **${size_mb} MB** (${size_bytes} bytes; gate ≤ $((max_bytes / 1000000)) MB)"
echo "- Versions: \`$(docker run --rm --entrypoint cat "$image" /opt/paperclip-browser/versions.json | tr -d '\n ')\`"
echo
echo "| Run | docker run wall ms | Playwright server ready ms | about:blank screenshot ms | static page screenshot ms |"
echo "| --- | --- | --- | --- | --- |"

for run in $(seq 1 "$runs"); do
  start_ns="$(date +%s%N)"
  result="$("${secure_run[@]}" "$image" /usr/local/bin/node /opt/paperclip-browser/bin/smoke.mjs)"
  wall_ms="$(( ($(date +%s%N) - start_ns) / 1000000 ))"
  if ! jq -e '.ok == true' >/dev/null <<<"$result"; then
    echo "smoke run $run failed: $result" >&2
    exit 1
  fi
  jq -r --arg run "$run" --arg wall "$wall_ms" \
    '.timingsMsFromProcessStart | "| \($run) | \($wall) | \(.playwrightServerReady) | \(.firstScreenshotAboutBlank) | \(.firstScreenshotStaticPage) |"' \
    <<<"$result"
done

container="$(docker run -d "${secure_flags[@]}" "$image")"
sleep 2
if [ "$(docker inspect --format '{{.State.Running}}' "$container")" != "true" ]; then
  docker logs "$container" >&2
  echo "placeholder supervisor exited early" >&2
  exit 1
fi
docker stop --time 10 "$container" >/dev/null
exit_code="$(docker inspect --format '{{.State.ExitCode}}' "$container")"
docker rm "$container" >/dev/null
if [ "$exit_code" != "0" ]; then
  echo "placeholder supervisor exited $exit_code on SIGTERM" >&2
  exit 1
fi
echo
echo "- Entrypoint (placeholder supervisor) runs read-only as uid 1001 and exits 0 on SIGTERM."

if [ "$size_bytes" -gt "$max_bytes" ]; then
  echo "image is ${size_bytes} bytes, over the ${max_bytes}-byte gate" >&2
  exit 1
fi

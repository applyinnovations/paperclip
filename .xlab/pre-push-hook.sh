#!/usr/bin/env bash
# xlab-pre-push-hook: local pre-push gate installed by `.xlab/dev.sh install-hooks`.
#
# Prevents pushing commits that have not passed `.xlab/dev.sh pr-check` (and
# fork-guard), eliminating push-and-pray CI loops.
#
# Escape hatches for work-in-progress saves:
#   - Set ALLOW_WIP_PUSH=1 in the environment, OR
#   - Prefix the top commit subject with `wip(` or `wip:`.
set -euo pipefail

root=$(git rev-parse --show-toplevel)
cd "$root"

zero_sha="0000000000000000000000000000000000000000"

if [ "${ALLOW_WIP_PUSH:-0}" = "1" ]; then
  printf '::: pre-push: skipping gate (ALLOW_WIP_PUSH=1)\n' >&2
  exit 0
fi

# Collect pushed local SHAs from git's pre-push stdin (<local_ref> <local_sha> <remote_ref> <remote_sha>).
# Ignore branch deletions (local_sha == all zeros). If stdin is empty (direct invocation), check HEAD.
shas=()
saw_stdin=false
if [ ! -t 0 ]; then
  while read -r _local_ref local_sha _remote_ref _remote_sha; do
    [ -n "${local_sha:-}" ] || continue
    saw_stdin=true
    if [ "$local_sha" = "$zero_sha" ]; then
      continue
    fi
    shas+=("$local_sha")
  done
fi

if ! $saw_stdin; then
  shas=("$(git rev-parse HEAD)")
elif [ ${#shas[@]} -eq 0 ]; then
  # Only deletions were pushed; nothing to gate.
  exit 0
fi

resolve_base_ref() {
  if [ -n "${XLAB_PRE_PUSH_BASE:-}" ] && git rev-parse --verify --quiet "${XLAB_PRE_PUSH_BASE}^{commit}" >/dev/null 2>&1; then
    printf '%s\n' "$XLAB_PRE_PUSH_BASE"
    return 0
  fi
  if git rev-parse --verify --quiet 'origin/xlab^{commit}' >/dev/null 2>&1; then
    printf '%s\n' "origin/xlab"
    return 0
  fi
  if git rev-parse --verify --quiet 'xlab^{commit}' >/dev/null 2>&1; then
    printf '%s\n' "xlab"
    return 0
  fi
  return 1
}

base=""
if ! base=$(resolve_base_ref); then
  printf '::: pre-push: could not find base ref (origin/xlab or xlab); set XLAB_PRE_PUSH_BASE or ALLOW_WIP_PUSH=1\n' >&2
  exit 1
fi

stamp_file=$root/.xlab/.cache/pr-check.passed
stamped_sha=""
if [ -f "$stamp_file" ]; then
  read -r stamped_sha _ <"$stamp_file" || true
fi

for sha in "${shas[@]}"; do
  subject=$(git log -1 --format=%s "$sha")
  case $subject in
    wip\(* | wip:* | WIP\(* | WIP:*)
      printf '::: pre-push: skipping gate for WIP commit (%s)\n' "$subject" >&2
      continue
      ;;
  esac

  if ! python3 -I "$root/.xlab/fork_guard.py" check "$base" "$sha"; then
    printf '::: pre-push: fork-guard failed for %s.\n' "${sha:0:12}" >&2
    printf '::: Run .xlab/dev.sh pr-check before pushing, or ALLOW_WIP_PUSH=1 for wip commits\n' >&2
    exit 1
  fi

  if [ -z "$stamped_sha" ] || [ "$stamped_sha" != "$sha" ]; then
    printf '::: pre-push: .xlab/.cache/pr-check.passed does not match pushed commit %s (stamped: %s).\n' \
      "${sha:0:12}" "${stamped_sha:-none}" >&2
    printf '::: Run .xlab/dev.sh pr-check before pushing, or ALLOW_WIP_PUSH=1 for wip commits\n' >&2
    exit 1
  fi
done

exit 0

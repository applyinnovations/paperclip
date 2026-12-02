#!/usr/bin/env bash
# Stops pull request checks for a commit that is no longer the PR's head
# (APP-2281). The paperclip Repository has a concurrency_limit, and
# Pipelines-as-Code refuses cancel-in-progress with one ("cancel in progress
# is not supported with concurrency limit"), so a push to a PR leaves the
# previous head's runs queued and running. A run that finds its commit
# superseded ends early, and successfully: the newer head has its own run,
# and only the head's checks gate a merge.
#
#   superseded.sh check URL PR REVISION
#     Exit 0 and say so when PR's head in URL is no longer REVISION; exit 1
#     when REVISION is the head or the head can't be read (when in doubt, run).
#   superseded.sh watch URL PR REVISION PID [INTERVAL]
#     Every INTERVAL seconds (default 60) while PID lives, check; once
#     superseded, signal PID with USR1 and stop PID's other descendants
#     (TERM, then KILL after 10 s). PID's USR1 trap decides how it ends.
#
# Needs only bash, git and procps' pgrep (nix-v1's image and the .xlab
# shell). The repository is public, so ls-remote needs no credentials.
set -euo pipefail

usage() {
  echo "usage: $0 check URL PR REVISION | watch URL PR REVISION PID [INTERVAL]" >&2
  exit 2
}

# Prints the PR's head commit, or nothing when it can't be read.
pr_head() {
  local url=$1 pr=$2 out
  out=$(timeout 30 git ls-remote "$url" "refs/pull/${pr}/head" 2>/dev/null) || return 0
  out=${out%%[[:space:]]*}
  if [[ $out =~ ^[0-9a-f]{40}$ ]]; then echo "$out"; fi
}

check() {
  local url=$1 pr=$2 revision=$3 head
  head=$(pr_head "$url" "$pr")
  if [ -n "$head" ] && [ "$head" != "$revision" ]; then
    echo "::: superseded: PR #${pr}'s head is now ${head}, not ${revision}; its own run checks it"
    return 0
  fi
  return 1
}

# Descendants of $1, leaving out the subtree rooted at $2 (this watcher).
descendants() {
  local child
  for child in $(pgrep -P "$1" || true); do
    [ "$child" = "$2" ] && continue
    echo "$child"
    descendants "$child" "$2"
  done
}

# Whether any of the given processes still lives.
alive() {
  local p
  for p in "$@"; do kill -0 "$p" 2>/dev/null && return 0; done
  return 1
}

watch() {
  local url=$1 pr=$2 revision=$3 pid=$4 interval=${5:-60} self=$BASHPID pids
  while kill -0 "$pid" 2>/dev/null; do
    sleep "$interval" &
    wait $! || true
    kill -0 "$pid" 2>/dev/null || return 0
    check "$url" "$pr" "$revision" || continue
    # Take the process list first: once its children die, PID's trap runs
    # and PID exits, and what is left is reparented out of reach.
    mapfile -t pids < <(descendants "$pid" "$self")
    kill -USR1 "$pid" 2>/dev/null || true
    [ "${#pids[@]}" -gt 0 ] || return 0
    kill -TERM "${pids[@]}" 2>/dev/null || true
    for _ in $(seq 100); do
      alive "${pids[@]}" || return 0
      sleep 0.1
    done
    kill -KILL "${pids[@]}" 2>/dev/null || true
    return 0
  done
}

[ $# -ge 1 ] || usage
command=$1; shift
case $command in
  check) [ $# -eq 3 ] || usage; check "$@" ;;
  watch) [ $# -ge 4 ] && [ $# -le 5 ] || usage; watch "$@" ;;
  *) usage ;;
esac

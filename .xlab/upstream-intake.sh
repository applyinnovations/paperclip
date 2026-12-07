#!/usr/bin/env bash
# Plan the weekly upstream checkpoint intake: the newest green commit on
# upstream master (or an expedited pin) as an intake/checkpoint-YYYYMMDD pull
# request into xlab, with a factual intake report. Holds no credentials and
# writes nothing to GitHub: it writes a plan to OUT_DIR, and
# .tekton/upstream-intake.yaml's publish task, which holds the token and runs
# no repository code, carries it out. Its GitHub API reads come from
# LOOKUP_FILE, which the pipeline's lookup task writes with the run's token
# (.xlab/intake_lookup.py); without one it makes them itself, anonymously, as
# when run locally.
#
#   1. Check fork master can fast-forward to upstream master (the publisher
#      re-checks and pushes it).
#   2. Pick the checkpoint: UPSTREAM_REF, else .xlab/upstream-pin.txt while
#      xlab lacks it, else the newest green upstream master commit.
#   3. If xlab already contains it, or a PR for it exists, plan nothing more.
#   4. Otherwise trial-merge it into xlab and write the plan and the report
#      (.xlab/intake_plan.py). The pull request is never auto-merged: the
#      Dependency Manager briefs it and the Engineer lands it.
#
#   nix develop ./.xlab --command .xlab/upstream-intake.sh OUT_DIR [LOOKUP_FILE]
#
# Plan files (absent when there is nothing to open): branch, sha, labels,
# body.md and upstream-checkpoint.json.
set -euo pipefail

out=${1:?usage: upstream-intake.sh OUT_DIR [LOOKUP_FILE]}
lookup=${2:-}
fork=${FORK:-applyinnovations/paperclip}
upstream=${UPSTREAM:-paperclipai/paperclip}
base=${BASE_BRANCH:-xlab}

mkdir -p "${out}"
out=$(cd "${out}" && pwd)
[ -z "${lookup}" ] || lookup=$(cd "$(dirname "${lookup}")" && pwd)/$(basename "${lookup}")
cd "$(git rev-parse --show-toplevel)"

cleanup=()
trap 'rm -f "${cleanup[@]}"' EXIT
if [ -z "${lookup}" ]; then
  lookup=$(mktemp)
  cleanup+=("${lookup}")
  FORK=${fork} UPSTREAM=${upstream} python3 -I .xlab/intake_lookup.py "${lookup}"
fi

git remote get-url upstream >/dev/null 2>&1 || git remote add upstream "https://github.com/${upstream}.git"
# In a blob:none partial clone (such as nix-v1 clone mode), mark upstream as a
# promisor remote too so intake_plan.py's trial merge can lazily fetch blobs
# that exist only in upstream rather than failing against origin alone.
if [ "$(git config --bool --get remote.origin.promisor 2>/dev/null || echo false)" = "true" ]; then
  git config remote.upstream.promisor true
  git config remote.upstream.partialclonefilter blob:none
fi
git fetch --quiet --prune origin "+refs/heads/${base}:refs/remotes/origin/${base}" \
  "+refs/heads/master:refs/remotes/origin/master" "+refs/heads/intake/*:refs/remotes/origin/intake/*"
git fetch --quiet --no-tags upstream "+refs/heads/master:refs/remotes/upstream/master"

if ! git merge-base --is-ancestor origin/master upstream/master; then
  echo "fork master has diverged from upstream master; not syncing" >&2
  exit 1
fi

UPSTREAM=${upstream} BASE_BRANCH=${base} python3 -I .xlab/intake_plan.py "${out}" "${lookup}"

#!/usr/bin/env bash
# Pull request checks for the xlab branch. Run inside the .xlab toolchain:
#   nix develop ./.xlab --command .xlab/ci.sh
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
export COREPACK_HOME="${COREPACK_HOME:-$PWD/.xlab/.cache/corepack}"
export CI=true

# CI_TEST_SCOPE picks what runs:
#   full (default)  everything below, then the whole suite in one process
#   changed         everything below, then the test files the PR adds or changes
#   lane            one lane of the nightly full suite (CI_TEST_LANE, from
#                   .xlab/full-test-lanes.txt): install, build and its shards,
#                   plus the static checks (xlab scripts, typecheck) in the
#                   lane that lists them
scope=${CI_TEST_SCOPE:-full}
run_static=true
lane_steps=()
case $scope in
  full | changed) ;;
  lane)
    : "${CI_TEST_LANE:?set CI_TEST_LANE to a lane in .xlab/full-test-lanes.txt}"
    lane_plan=$(python3 -I .xlab/full_test_lanes.py plan "$CI_TEST_LANE")
    mapfile -t lane_steps <<<"$lane_plan"
    run_static=false
    for entry in "${lane_steps[@]}"; do
      if [ "$entry" = static ]; then run_static=true; fi
    done
    ;;
  *)
    echo "unknown CI_TEST_SCOPE=${scope} (full, changed or lane)" >&2
    exit 2
    ;;
esac

# Upstream CI runs as an ordinary user on Ubuntu, and parts of the suite
# assume it. Tekton's nix-v1 step runs this script as root (inside a user
# namespace) on the nixos/nix image, which has no FHS loader and nothing in
# /usr/bin. When the root filesystem is ours to change (CI, never a
# workstation), make it look like upstream's runner instead of editing tests.
fhs_ci=false
if [ -w / ] && [ "$(id -u)" = 0 ] && [ -n "${XLAB_GLIBC:-}" ]; then
  fhs_ci=true
fi

if $fhs_ci; then
  # Prebuilt binaries from npm (opencode-ai's postinstall runs its CLI,
  # embedded Postgres) expect the FHS dynamic loader.
  loader=/lib64/ld-linux-x86-64.so.2
  if [ ! -e "$loader" ]; then
    mkdir -p /lib64
    ln -s "$XLAB_GLIBC/lib/ld-linux-x86-64.so.2" "$loader"
  fi
  # Tests start children with PATH=/usr/bin:/bin (git, bash, getconf, ps...).
  IFS=: read -ra path_dirs <<<"$PATH"
  for dir in "${path_dirs[@]}"; do
    case $dir in /nix/store/*) ;; *) continue ;; esac
    for bin in "$dir"/*; do
      name=${bin##*/}
      if [ -x "$bin" ] && [ ! -e "/usr/bin/$name" ]; then ln -s "$bin" "/usr/bin/$name"; fi
    done
  done
  # Ubuntu has /bin/bash; nixos/nix ships only /bin/sh. Sandbox fixtures spawn
  # "bash" as /bin/bash (execution-target-sandbox.test.ts run-log streaming).
  if [ ! -e /bin/bash ] && [ -e /usr/bin/bash ]; then ln -s /usr/bin/bash /bin/bash; fi
fi

# Runs and times a command, returning its status: under set -e a failed step
# still ends the script, and `step ... || ...` can carry on past it.
step() {
  local name=$1; shift
  local start=$SECONDS status=0
  echo "::: ${name}"
  "$@" || status=$?
  if [ "$status" = 0 ]; then
    echo "::: ${name} done in $((SECONDS - start))s"
  else
    echo "::: ${name} failed with exit code ${status} after $((SECONDS - start))s"
  fi
  return "$status"
}

if $run_static; then
  # The fork's own CI scripts (.xlab/*.py, intake-push.sh).
  step xlab-scripts env PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s .xlab -p 'test_*.py'
fi
step install pnpm install --frozen-lockfile
if $run_static; then
  step typecheck pnpm -r typecheck
fi
step build pnpm build

# The tests run as this user when the script runs as root: embedded Postgres
# refuses root, and file-mode and ownership checks differ under root.
as_test_user=()
if $fhs_ci; then
  # Embedded Postgres' bundled ICU needs the distribution's libstdc++; its
  # binaries search their own lib directory ($ORIGIN/../lib) first.
  for lib in node_modules/.pnpm/@embedded-postgres+linux-x64@*/node_modules/@embedded-postgres/linux-x64/native/lib; do
    if [ -d "$lib" ]; then ln -sf "$XLAB_LIBSTDCXX" "$lib/libstdc++.so.6"; fi
  done
  # The pod's volumes have an fsGroup, so their directories are setgid and
  # new directories inherit it. Some tests reject setgid entries in trees
  # they create (upstream's runner puts them under /tmp), so stop the
  # inheritance at the roots and in the checkout.
  chmod g-s /tmp
  find . -type d -perm -2000 -exec chmod g-s {} +
  # Its own HOME and TMPDIR: nix develop's TMPDIR is private to root.
  test_root=$(mktemp -d /tmp/ci-test.XXXXXX)
  mkdir "$test_root/home" "$test_root/tmp"
  grep -q '^ci-test:' /etc/passwd || echo "ci-test:x:1000:1000:CI tests:${test_root}/home:/bin/sh" >> /etc/passwd
  grep -q '^ci-test:' /etc/group || echo 'ci-test:x:1000:' >> /etc/group
  chmod 755 "$test_root"
  chown -R 1000:1000 . "$test_root/home" "$test_root/tmp"
  # Root still reads the checkout below (git diff for pull requests).
  git config --global --add safe.directory "$PWD"
  # tini -s reaps orphaned test children, as an init would; nothing in the
  # step does, and some tests wait for a killed child to disappear. The
  # tests also run without the compiler variables the Nix shell exports
  # (AR=ar, CC=gcc, ...): Ubuntu sets none, and the redactor masks their
  # short values inside unrelated strings.
  # nix-v1 mounts its scratch volume at /tmp, so the tests' temporary
  # directories sit on a different filesystem from /. Git then stops its
  # repository search at /tmp and reports "not a git repository (or any
  # parent up to mount point /)" instead of "(or any of the parent
  # directories)", which the server matches to recognise a plain directory.
  # Upstream's /tmp is on the root filesystem; let Git search across mounts
  # as it would there.
  as_test_user=(env -u AR -u AS -u CC -u CXX -u LD -u NM -u OBJCOPY -u OBJDUMP
    -u RANLIB -u READELF -u SIZE -u STRINGS -u STRIP
    HOME="$test_root/home" TMPDIR="$test_root/tmp" GIT_DISCOVERY_ACROSS_FILESYSTEM=1
    setpriv --reuid=1000 --regid=1000 --clear-groups -- tini -s --)
fi
# Pull requests run the test files they add or change. Import-graph selection
# (vitest --changed) still picks most of the suite for any server change, and
# the full suite takes hours on one pod, so it runs nightly from
# .tekton/full-tests.yaml, spread over lanes, and before a deploy.
if [ "$scope" = changed ]; then
  : "${CI_BASE_REF:?set CI_BASE_REF to the target branch ref}"
  diff_base=$CI_BASE_REF
  # An upstream intake pull request merges a stable release, changing
  # hundreds of upstream test files that upstream's CI already ran on that
  # exact commit. When HEAD contains an upstream stable release the base
  # does not, compare with that release instead: the tests that run are the
  # ones that differ from upstream's (carried patches, the merge resolution,
  # anything else the PR changes). Decided from history, not branch names.
  git fetch --quiet --no-tags --filter=blob:none https://github.com/paperclipai/paperclip.git \
    '+refs/tags/v*:refs/ci/upstream-tags/v*'
  mapfile -t releases < <(git for-each-ref --sort=-v:refname --format='%(refname:lstrip=3)' refs/ci/upstream-tags/ \
    | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' || true)
  # A checkpoint pull request merges a green upstream master commit, not a
  # release, and records it in .xlab/upstream-checkpoint.json. Compare with
  # that commit when it is on upstream master, in HEAD and not yet in the base;
  # it is newer than any release HEAD contains. Without this a checkpoint
  # selects nearly the whole suite, which cannot finish in one pod's time.
  checkpoint=$(jq -r '.sha // empty' .xlab/upstream-checkpoint.json 2>/dev/null || true)
  if [[ "$checkpoint" =~ ^[0-9a-f]{40}$ ]]; then
    git fetch --quiet --no-tags --filter=blob:none https://github.com/paperclipai/paperclip.git \
      '+refs/heads/master:refs/ci/upstream-master'
    if git merge-base --is-ancestor "$checkpoint" refs/ci/upstream-master &&
      git merge-base --is-ancestor "$checkpoint" HEAD &&
      ! git merge-base --is-ancestor "$checkpoint" "$CI_BASE_REF"; then
      diff_base=$checkpoint
      echo "::: upstream checkpoint ${checkpoint:0:12}: selecting tests that differ from upstream master there"
    fi
  fi
  for release in "${releases[@]}"; do
    [ "$diff_base" = "$CI_BASE_REF" ] || break
    if git merge-base --is-ancestor "refs/ci/upstream-tags/${release}" HEAD &&
      ! git merge-base --is-ancestor "refs/ci/upstream-tags/${release}" "$CI_BASE_REF"; then
      diff_base="refs/ci/upstream-tags/${release}"
      echo "::: upstream intake of ${release}: selecting tests that differ from upstream's release"
      break
    fi
  done
  # --no-renames: a renamed test counts as added, and the diff never needs a
  # blob the partial clone lacks.
  mapfile -t tests < <(git diff --name-only --no-renames --diff-filter=AM "$diff_base" HEAD \
    | grep -E '\.test\.(ts|tsx|mts|js|mjs)$' || true)
  # A few sources decide behaviour that distant suites depend on; changing
  # one also runs the tests .xlab/ci-test-map.txt lists for it. A stale map
  # fails here rather than selecting fewer tests.
  # (An assignment, not a process substitution: set -e sees its exit status.)
  mapped=$(python3 .xlab/ci_test_map.py "$diff_base")
  mapfile -t tests < <(printf '%s\n' "${tests[@]}" "$mapped" | grep -v '^$' | sort -u || true)
  # Packages excluded from the pnpm workspace (sandbox providers) install
  # standalone without a lockfile, as upstream builds them, and run their own
  # vitest config; the root vitest projects do not include them.
  mapfile -t members < <(pnpm m ls --depth -1 --json | jq -r '.[].path')
  workspace_tests=()
  runner_e2e_tests=()
  runner_e2e_node_tests=()
  declare -A standalone_tests=()
  for file in "${tests[@]}"; do
    # tests/runner-e2e is no root vitest project, and the root run drops its
    # files without a word (APP-1274). They run under their own config, as
    # `pnpm test:e2e:runner:unit` does; its node:test files run under node.
    case $file in
      tests/runner-e2e/*)
        if grep -qE "from ['\"]node:test['\"]" "$file"; then
          runner_e2e_node_tests+=("$file")
        else
          runner_e2e_tests+=("$file")
        fi
        continue
        ;;
    esac
    dir=$(dirname "$file")
    while [ "$dir" != . ] && [ ! -f "$dir/package.json" ]; do dir=$(dirname "$dir"); done
    if [ "$dir" != . ] && ! printf '%s\n' "${members[@]}" | grep -qxF "$PWD/$dir"; then
      standalone_tests[$dir]+="${file#"$dir"/}"$'\n'
    else
      workspace_tests+=("$file")
    fi
  done
  # Retry a failed test once, as upstream's PR lane does
  # (scripts/ci/vitest-retry.mjs): the first test in a file pays the cold Vite
  # transform of its imports inside its own timeout, which a loaded node pushes
  # past vitest's 5s default. The root config's retry reporter names every pass
  # that needed the retry. PAPERCLIP_VITEST_RETRY=0 turns it off.
  export PAPERCLIP_VITEST_RETRY="${PAPERCLIP_VITEST_RETRY:-1}"
  vitest_retry=(--retry="$PAPERCLIP_VITEST_RETRY")
  if [ ${#workspace_tests[@]} -gt 0 ]; then
    step test "${as_test_user[@]}" pnpm exec vitest run "${vitest_retry[@]}" "${workspace_tests[@]}"
  fi
  if [ ${#runner_e2e_tests[@]} -gt 0 ]; then
    step "test runner-e2e" "${as_test_user[@]}" pnpm exec vitest run "${vitest_retry[@]}" --config tests/runner-e2e/vitest.config.ts "${runner_e2e_tests[@]}"
  fi
  if [ ${#runner_e2e_node_tests[@]} -gt 0 ]; then
    step "test runner-e2e node" "${as_test_user[@]}" node scripts/ci-profile/node-test.mjs "${runner_e2e_node_tests[@]}"
  fi
  for dir in "${!standalone_tests[@]}"; do
    mapfile -t files < <(printf '%s' "${standalone_tests[$dir]}")
    step "install $dir" "${as_test_user[@]}" pnpm install --dir "$dir" --ignore-workspace --no-lockfile --no-frozen-lockfile
    "${as_test_user[@]}" node scripts/link-plugin-dev-sdk.mjs
    step "test $dir" "${as_test_user[@]}" pnpm --dir "$dir" exec vitest run "${vitest_retry[@]}" "${files[@]}"
  done
  if [ ${#tests[@]} -eq 0 ]; then
    echo "::: test skipped: the change adds or edits no test files"
  fi
elif [ "$scope" = lane ]; then
  # Every shard runs even after one fails, so one failure cannot hide the
  # rest (pnpm test:run stops at its first failed group).
  failed=()
  for entry in "${lane_steps[@]}"; do
    [ "$entry" != static ] || continue
    label=${entry%%$'\t'*}
    read -ra shard_command <<<"${entry#*$'\t'}"
    step "test ${label}" "${as_test_user[@]}" "${shard_command[@]}" || failed+=("$label")
  done
  if [ ${#failed[@]} -gt 0 ]; then
    printf '::: failed shard: %s\n' "${failed[@]}"
    exit 1
  fi
else
  step test "${as_test_user[@]}" pnpm test:run
fi

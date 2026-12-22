#!/usr/bin/env bash
# Pull request checks for the xlab branch. Run inside the .xlab toolchain:
#   nix develop path:./.xlab --command .xlab/ci.sh
# (test-affected starts change-scoped runs that need no cargo in the lean
# path:./.xlab#js shell; this script re-enters the full one when its plan
# needs cargo after all.)
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
export COREPACK_HOME="${COREPACK_HOME:-$PWD/.xlab/.cache/corepack}"
export CI=true

# CI_TEST_SCOPE picks what runs:
#   full (default)  everything below, then the whole suite in one process
#   changed         change-scoped PR checks: .xlab tests (when the change
#                   touches .xlab/, .tekton/ or a path they read), ci-test-map check,
#                   fast-skip for docs/fork-meta-only PRs, scoped install,
#                   typecheck (two checkers on >= 16 GiB cgroups), emit-only build (skipping unchanged
#                   workspace packages and unchanged Rust builds), and the
#                   tests the PR adds, changes or maps via ci-test-map.txt
#   lane            one lane of the nightly full suite (CI_TEST_LANE, from
#                   .xlab/full-test-lanes.txt): install, build and its shards,
#                   plus the static checks (xlab scripts, typecheck) in the
#                   lane that lists them
scope=${CI_TEST_SCOPE:-full}
workspace_concurrency=${CI_WORKSPACE_CONCURRENCY:-2}
parallel_typecheck_and_test=${CI_PARALLEL_TYPECHECK_AND_TEST:-1}
shard_total=${CI_TEST_SHARD_TOTAL:-1}
shard_index=${CI_TEST_SHARD_INDEX:-1}
run_static=true
lane_steps=()
# Read and drop ci.sh's own control variables so the tests never see them
# (the run-failure redactor masks short host values as whole tokens, APP-1694).
#   XLAB_CI_PRECHECKS_DONE=1  set when the Rust guard below re-enters this
#                             script in the full shell: the .xlab tests and
#                             the pnpm pin already ran
#   XLAB_CI_RUST_REEXEC=1     set on that re-entry, so it happens at most once
#   XLAB_CI_MEMORY_LIMIT_BYTES  test hook: the cgroup memory limit to assume
#                             (a byte count or "max") instead of reading it
#   XLAB_CI_SYSROOT           test hook: a directory standing in for / when
#                             reading /proc/self/cgroup, /sys/fs/cgroup and
#                             /proc/meminfo
ci_prechecks_done=${XLAB_CI_PRECHECKS_DONE:-0}
ci_rust_reexec=${XLAB_CI_RUST_REEXEC:-0}
ci_memory_limit_override=${XLAB_CI_MEMORY_LIMIT_BYTES:-}
ci_sysroot=${XLAB_CI_SYSROOT:-}
unset XLAB_CI_PRECHECKS_DONE XLAB_CI_RUST_REEXEC XLAB_CI_MEMORY_LIMIT_BYTES XLAB_CI_SYSROOT

# The tightest memory limit file under cgroup mount $1 on the way from this
# process's cgroup $2 (a path from /proc/self/cgroup) up to the mount's root,
# as "<value> <file>": a byte count, "max" when no level sets one, or the
# file's text when it is neither (counted as small). Nothing when no level
# has the file.
ci_cgroup_limit_under() {
  local mount=$1 rel=$2 file_name=$3 dir best="" best_file="" value
  case $rel in
    */../* | */.. | ../* | ..) rel=/ ;;
  esac
  rel=${rel%/}
  dir=$mount$rel
  while :; do
    if [ -r "$dir/$file_name" ]; then
      value=""
      read -r value <"$dir/$file_name" || true
      if [[ "$value" =~ ^[0-9]+$ ]] && (( ${#value} <= 18 )); then
        if [ -z "$best" ] || [ "$best" = max ] || (( value < best )); then
          best=$value best_file=$dir/$file_name
        fi
      elif [[ "$value" =~ ^[0-9]+$ ]] || [ "$value" = max ]; then
        # No limit at this level (v2 "max", v1's near-2^63 "unlimited").
        [ -n "$best" ] || best=max best_file=$dir/$file_name
      else
        printf '%s %s\n' "${value:-unknown}" "$dir/$file_name"
        return 0
      fi
    fi
    [ "$dir" != "$mount" ] && [ -n "$dir" ] || break
    dir=${dir%/*}
    [ "${#dir}" -ge "${#mount}" ] || dir=$mount
  done
  [ -z "$best" ] || printf '%s %s\n' "$best" "$best_file"
}

# This container's cgroup memory limit as "<value> <source>": a byte count,
# "max" (none) or "unknown" (no cgroup file to read). The limit sits on this
# process's own cgroup, named in /proc/self/cgroup, which is not always the
# root of /sys/fs/cgroup: nix-v1's run step is privileged, and a privileged
# container keeps the host's cgroup namespace, so /sys/fs/cgroup is the
# node's root cgroup (which has no memory.max) and the step's 24Gi limit is
# in its kubepods/.../<container> directory (APP-8346).
ci_memory_limit() {
  if [ -n "$ci_memory_limit_override" ]; then
    printf '%s XLAB_CI_MEMORY_LIMIT_BYTES\n' "$ci_memory_limit_override"
    return 0
  fi
  local cgroups=/sys/fs/cgroup v2_path=/ v1_path=/ line controllers path found
  if [ -r "$ci_sysroot/proc/self/cgroup" ]; then
    while IFS= read -r line; do
      controllers=${line#*:}
      path=${controllers#*:}
      controllers=${controllers%%:*}
      case ${line%%:*}:$controllers in
        0:) v2_path=$path ;;
        *:memory | *:memory,* | *:*,memory | *:*,memory,*) v1_path=$path ;;
      esac
    done <"$ci_sysroot/proc/self/cgroup"
  fi
  found=$(ci_cgroup_limit_under "$ci_sysroot$cgroups" "$v2_path" memory.max)
  [ -n "$found" ] || found=$(ci_cgroup_limit_under "$ci_sysroot$cgroups/memory" "$v1_path" memory.limit_in_bytes)
  if [ -n "$found" ]; then
    printf '%s\n' "${found/" $ci_sysroot/"/" /"}"
    return 0
  fi
  printf 'unknown no-cgroup-file\n'
}

# Whether the limit is at least 16 GiB or there is none (cgroup v2 "max", or
# v1's near-2^63 "unlimited"). 16 GiB is scripts/run-tsc.mjs's
# LOW_MEMORY_LIMIT_BYTES: test-affected's run step has a 24Gi limit, agent
# sandboxes 8-12 GiB. With no cgroup file to read at all, the machine's
# MemTotal is the only ceiling: large when it is at least 16 GiB (as
# scripts/run-tsc.mjs and .xlab/dev_loop.py treat an unreadable limit as none),
# small when it is below or unreadable too.
ci_memory_limit_found=$(ci_memory_limit)
ci_memory_limit_value=${ci_memory_limit_found%% *}
ci_memory_limit_source=${ci_memory_limit_found#* }
ci_large_memory=false
case $ci_memory_limit_value in
  max) ci_large_memory=true ;;
  unknown)
    ci_mem_total_kib=""
    if [ "$ci_memory_limit_source" = no-cgroup-file ] && [ -r "$ci_sysroot/proc/meminfo" ]; then
      ci_mem_total_kib=$(sed -n 's/^MemTotal:[[:space:]]*\([0-9]\{1,15\}\) kB$/\1/p' "$ci_sysroot/proc/meminfo")
    fi
    if [ -n "$ci_mem_total_kib" ]; then
      ci_memory_limit_value="unknown, MemTotal ${ci_mem_total_kib} kB"
      (( ci_mem_total_kib >= 16777216 )) && ci_large_memory=true
    fi
    ;;
  *)
    if [[ "$ci_memory_limit_value" =~ ^[0-9]+$ ]] &&
      { (( ${#ci_memory_limit_value} >= 19 )) || (( ci_memory_limit_value >= 17179869184 )); }; then
      ci_large_memory=true
    fi
    ;;
esac
echo "::: memory: cgroup memory limit ${ci_memory_limit_value} (${ci_memory_limit_source}), large=${ci_large_memory}"

# Typecheck memory mode (APP-8312, as .xlab/dev_loop.py does since APP-4905).
# On a >= 16 GiB cgroup the server's layered typecheck runs without
# --singleThreaded and with two checkers: 5.59 GiB cold / 1.10 GiB warm peak,
# about half the warm time of one thread. Below 16 GiB it stays single
# threaded. An explicit PAPERCLIP_TYPECHECK_LOW_MEMORY=0|1 always wins.
# Commands that run server/package.json's typecheck (which does not cap
# --checkers) or every workspace at once keep low memory unless the caller
# says otherwise: typecheck_fallback_low_memory.
case ${PAPERCLIP_TYPECHECK_LOW_MEMORY:-} in
  0 | 1)
    typecheck_low_memory=$PAPERCLIP_TYPECHECK_LOW_MEMORY
    typecheck_fallback_low_memory=$PAPERCLIP_TYPECHECK_LOW_MEMORY
    ;;
  *)
    typecheck_low_memory=1
    $ci_large_memory && typecheck_low_memory=0
    typecheck_fallback_low_memory=1
    ;;
esac
server_layer_typecheck_cmd="node scripts/typecheck-layers.mjs"

if [[ ! "$shard_total" =~ ^[1-9][0-9]*$ ]]; then
  echo "invalid CI_TEST_SHARD_TOTAL=${shard_total} (must be a positive integer)" >&2
  exit 2
fi
if [[ ! "$shard_index" =~ ^[1-9][0-9]*$ ]] || (( shard_index < 1 || shard_index > shard_total )); then
  echo "invalid CI_TEST_SHARD_INDEX=${shard_index} (must be 1..${shard_total})" >&2
  exit 2
fi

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

# Sample the same cumulative run-container counters on both PR runners.
# Nix entered the shell before this script started. Its writes are included.
# Never substitute the node's root counters for a missing step cgroup.
ci_io_snapshot() {
  local point=$1 hierarchy controllers path file="" device fields field seen=false
  [[ $scope == changed && -n ${CI_USERNS_NONROOT_UID:-} ]] || return 0
  if [[ -r $ci_sysroot/proc/self/cgroup ]]; then
    while IFS=: read -r hierarchy controllers path; do
      if [[ $hierarchy == 0 && -z $controllers && $path == /* && $path != *..* ]]; then
        file="$ci_sysroot/sys/fs/cgroup${path%/}/io.stat"
        break
      fi
    done < "$ci_sysroot/proc/self/cgroup" || :
  fi
  if [[ -r $file ]]; then
    while read -r device fields; do
      [[ $device =~ ^[0-9]+:[0-9]+$ ]] || continue
      for field in $fields; do
        if [[ $field =~ ^wbytes=([0-9]+)$ ]]; then
          printf 'xlab_io snapshot=%s device=%s total_write_bytes=%s\n' "$point" "$device" "${BASH_REMATCH[1]}" >&2
          seen=true
          break
        fi
      done
    done < "$file" || :
  fi
  if ! $seen; then printf 'xlab_io snapshot=%s status=unavailable\n' "$point" >&2; fi
}
ci_io_snapshot shell || :

# Failure digest & temporary resource tracking.
digest_dir=$(mktemp -d /tmp/ci-digest.XXXXXX)
chmod 777 "$digest_dir"
ci_current_step=""
ci_failed_step=""
ci_failed_code=0
ci_failed_logs=()
ci_failed_shards=()
ci_failed_repro_cmds=()
parallel_static_pid=""

on_exit() {
  local exit_code=$?
  set +e
  if [ -n "${parallel_static_pid:-}" ]; then
    kill "$parallel_static_pid" 2>/dev/null || true
    wait "$parallel_static_pid" 2>/dev/null || true
    parallel_static_pid=""
  fi
  if [ "$exit_code" -ne 0 ] && [ -f .xlab/ci_failure_digest.py ]; then
    local failed_step=${ci_failed_step:-${ci_current_step:-ci.sh}}
    local digest_args=(
      --step "$failed_step"
      --exit-code "$exit_code"
      --repo-root "$PWD"
    )
    if [ -n "${digest_dir:-}" ] && [ -d "$digest_dir" ]; then
      digest_args+=(--digest-dir "$digest_dir")
    fi
    if [ ${#ci_failed_logs[@]} -gt 0 ]; then
      local log_file
      for log_file in "${ci_failed_logs[@]}"; do
        if [ -f "$log_file" ]; then
          digest_args+=(--log-file "$log_file")
        fi
      done
    fi
    if [ ${#ci_failed_shards[@]} -gt 0 ]; then
      local shard
      for shard in "${ci_failed_shards[@]}"; do
        digest_args+=(--failed-shard "$shard")
      done
    fi
    if [ ${#ci_failed_repro_cmds[@]} -gt 0 ]; then
      local repro_cmd
      for repro_cmd in "${ci_failed_repro_cmds[@]}"; do
        digest_args+=(--repro-cmd "$repro_cmd")
      done
    fi
    python3 -I .xlab/ci_failure_digest.py "${digest_args[@]}" || true
  fi
  if [ -n "${digest_dir:-}" ] && [ -d "$digest_dir" ]; then
    rm -rf "$digest_dir"
  fi
  ci_io_snapshot exit || :
}
trap on_exit EXIT

# Upstream CI runs as an ordinary user on Ubuntu, and parts of the suite
# assume it. Tekton's nix-v1 step runs this script as root (inside a user
# namespace) on the nixos/nix image, which has no FHS loader and nothing in
# /usr/bin (and only /bin/sh in /bin). When the root filesystem is ours to
# change (CI, never a workstation), make it look like upstream's usrmerged
# Ubuntu runner instead of editing tests.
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
  # Ubuntu's sh is dash, and upstream code reads its messages: the Daytona
  # file sync recognises a full disk by dash's "File size limit exceeded"
  # (bash in POSIX mode prints nothing). Answer `sh` with dash, first on PATH
  # and at /usr/bin/sh, as on upstream's runner. /bin/sh stays the image's.
  # Not a plain symlink: nixpkgs' dash (0.5.13) execs the last command of
  # `sh -c` in place, so a tar killed by SIGXFSZ has no shell left to report
  # it. Ubuntu's dash 0.5.12 waits and prints the message (pr-test-full-47qzz,
  # file-sync-capacity.test.ts). The wrapper execs dash itself, so no extra
  # process sits between the caller and its shell: tests that signal or
  # watch that pid (native-github-access.test.ts, pr-test-full-k5rd4) see
  # dash. For `sh -c`, it appends `exit $?` to the script so the last
  # command is no longer last and dash waits for it, as 0.5.12 does.
  if dash_bin=$(command -v dash); then
    mkdir -p /usr/local/xlab-sh
    cat >/usr/local/xlab-sh/sh <<EOF
#!$dash_bin
if [ "\$#" -ge 2 ] && [ "\$1" = "-c" ]; then
  script=\$2
  shift 2
  exec "$dash_bin" -c "\$script
exit \\\$?" "\$@"
fi
exec "$dash_bin" "\$@"
EOF
    chmod 755 /usr/local/xlab-sh/sh
    export PATH="/usr/local/xlab-sh:$PATH"
    [ -e /usr/bin/sh ] || ln -s /usr/local/xlab-sh/sh /usr/bin/sh
  fi
  # Tests and dependencies (such as embedded Postgres teardown calling /bin/ps
  # and /bin/rm) start children with PATH=/usr/bin:/bin or invoke /bin/*
  # directly. Mirror every /nix/store binary on PATH into both /usr/bin and
  # /bin (when writable) for full Ubuntu FHS parity.
  mkdir -p /usr/bin
  link_bin=false
  if [ -d /bin ] && [ -w /bin ]; then
    link_bin=true
  fi
  IFS=: read -ra path_dirs <<<"$PATH"
  for dir in "${path_dirs[@]}"; do
    case $dir in /nix/store/*) ;; *) continue ;; esac
    for bin in "$dir"/*; do
      bin_name=${bin##*/}
      if [ -x "$bin" ] && [ ! -d "$bin" ]; then
        if [ ! -e "/usr/bin/$bin_name" ] && [ ! -L "/usr/bin/$bin_name" ]; then
          ln -s "$bin" "/usr/bin/$bin_name"
        fi
        if $link_bin && [ ! -e "/bin/$bin_name" ] && [ ! -L "/bin/$bin_name" ]; then
          ln -s "$bin" "/bin/$bin_name"
        fi
      fi
    done
  done
  # Fallback in case bash lived outside /nix/store/*.
  if $link_bin && [ ! -e /bin/bash ] && [ ! -L /bin/bash ] && [ -e /usr/bin/bash ]; then
    ln -s /usr/bin/bash /bin/bash
  fi
fi

# Runs and times a command, returning its status: under set -e a failed step
# still ends the script, and `step ... || ...` can carry on past it.
# Not `local name`: nix develop exports name=nix-shell-env, and a local of an
# exported name stays exported, so every step's command saw name=test and
# the run-failure redactor masked "test" in file names (APP-1694).
# Parallel commands share the step cgroup. Only mark sequential phases.
# The Task logs a whole-run total independently, including parallel activity.
ci_io=false
if [[ ${XLAB_CHECK_IO:-} == 1 && -r /etc/xlab/step-io.sh ]]; then
  . /etc/xlab/step-io.sh
  ci_io=true
fi

step() {
  local step_name=$1; shift
  local start=$SECONDS status=0
  ci_current_step=$step_name
  echo "::: ${step_name}"
  local sample_io=false
  case "$step_name" in
    pnpm-cache|install|preflight) if $ci_io; then xlab_io_begin; sample_io=true; fi ;;
  esac
  "$@" || status=$?
  if $sample_io; then xlab_io_mark "$step_name"; fi
  if [ "$status" = 0 ]; then
    echo "::: ${step_name} done in $((SECONDS - start))s"
    ci_current_step=""
  else
    echo "::: ${step_name} failed with exit code ${status} after $((SECONDS - start))s"
    ci_failed_step=$step_name
    ci_failed_code=$status
  fi
  return "$status"
}

# Like step(), but also tees stdout+stderr to a log file so the failure digest
# can parse Vitest terminal output and crash excerpts even when no JSON report
# was written (e.g., lane shards, full-suite runs, or early runner crashes).
# Same reason as step(): avoid `local name` so an exported Nix `name` variable
# is never overwritten and leaked into test commands (APP-1694).
run_step_logged() {
  local step_name=$1 log_file=$2; shift 2
  local start=$SECONDS status=0
  ci_current_step=$step_name
  echo "::: ${step_name}"
  "$@" 2>&1 | tee "$log_file" || status=$?
  if [ "$status" = 0 ]; then
    echo "::: ${step_name} done in $((SECONDS - start))s"
    ci_current_step=""
  else
    echo "::: ${step_name} failed with exit code ${status} after $((SECONDS - start))s"
    ci_failed_step=$step_name
    ci_failed_code=$status
  fi
  return "$status"
}

# Whether /dev/shm can hold the embedded-Postgres test clusters: writable,
# >= 2 GiB free (default k8s /dev/shm is 64 MiB) and not mounted noexec.
# Only Postgres goes there (PAPERCLIP_TEST_POSTGRES_TMPFS=1, from #293); TMPDIR
# stays on /tmp, because the server rejects plugin local folders under /dev
# (APP-37) and tests create those under os.tmpdir().
shm_fits_test_postgres() {
  if [ "${CI_SHM_TMPDIR:-1}" != "1" ] || [ ! -d /dev/shm ] || [ ! -w /dev/shm ]; then
    return 1
  fi
  local avail_kb=""
  { read -r _; read -r _ _ _ avail_kb _; } < <(df -Pk /dev/shm 2>/dev/null || true)
  if [[ ! "$avail_kb" =~ ^[0-9]+$ ]] || (( avail_kb < 2097152 )); then
    return 1
  fi
  local probe ok=1
  probe=$(mktemp -d /dev/shm/ci-test-probe.XXXXXX 2>/dev/null) || return 1
  printf '#!/bin/sh\nexit 0\n' >"$probe/.exec-check"
  chmod 700 "$probe/.exec-check"
  if "$probe/.exec-check" 2>/dev/null; then ok=0; fi
  rm -rf "$probe"
  return "$ok"
}

# Deterministic 1-based round-robin sharding of a sorted array by name.
shard_array() {
  local -n _shard_src=$1
  local _idx=$2 _total=$3
  local _shard_out=() _shard_i
  for ((_shard_i = 0; _shard_i < ${#_shard_src[@]}; _shard_i++)); do
    if (( (_shard_i % _total) + 1 == _idx )); then
      _shard_out+=("${_shard_src[_shard_i]}")
    fi
  done
  _shard_src=("${_shard_out[@]}")
}

# The tests run as an unprivileged user when the script runs as root: embedded
# Postgres refuses root, and file-mode and ownership checks differ under root.
as_test_user=()
test_user_prepared=false
# Whether a general shard of this lane selects upstream's dot-runner.test.ts,
# asked of upstream's own sharder (--dry-run lists the shard's files).
lane_runs_dot_runner() {
  local entry cmd args
  for entry in "${lane_steps[@]}"; do
    cmd=${entry#*$'\t'}
    case $cmd in *"test:run:general -- "*) ;; *) continue ;; esac
    args=${cmd#*test:run:general -- }
    # shellcheck disable=SC2086 # the shard's own word-split arguments
    if node scripts/run-vitest-stable.mjs --mode general $args --dry-run 2>/dev/null |
      grep -q 'dot-runner\.test\.ts'; then
      return 0
    fi
  done
  return 1
}

prepare_test_user() {
  if $test_user_prepared; then
    return 0
  fi
  test_user_prepared=true
  # Nix stdenv and CI-wrapper variables whose short values (name=nix-shell-env,
  # outputs=out, IN_NIX_SHELL=impure, NIX_BUILD_CORES=<node cores>,
  # XLAB_DEV_SHELL=full/js, CI_TEST_SCOPE, CI_TEST_LANE, ...) are redacted as
  # whole tokens by collectHostEnvironmentTokenSecrets (APP-1694).
  local ci_env_unsets=(
    -u name -u outputs -u IN_NIX_SHELL -u NIX_BUILD_CORES
    -u XLAB_DEV_SHELL -u CI_TEST_SCOPE -u CI_TEST_LANE
    -u CI_TEST_SHARD_TOTAL -u CI_TEST_SHARD_INDEX -u CI_WORKSPACE_CONCURRENCY
    -u CI_BASE_REF
  )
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
    local postgres_tmpfs=()
    if shm_fits_test_postgres; then
      postgres_tmpfs=(PAPERCLIP_TEST_POSTGRES_TMPFS=1)
      echo "::: using /dev/shm for embedded Postgres test clusters"
    fi
    grep -q '^ci-test:' /etc/passwd || echo "ci-test:x:1000:1000:CI tests:${test_root}/home:/bin/sh" >> /etc/passwd
    grep -q '^ci-test:' /etc/group || echo 'ci-test:x:1000:' >> /etc/group
    chmod 755 "$test_root"
    chown -R 1000:1000 . "$test_root/home" "$test_root/tmp"
    # Standalone package installs run as the test user and write to the pnpm
    # store, which may live outside the checkout (/tmp/ci-pnpm-store).
    if [ -n "${npm_config_store_dir:-}" ] && [ -d "$npm_config_store_dir" ]; then
      chown -R 1000:1000 "$npm_config_store_dir"
    fi
    # Root still reads the checkout below (git diff for pull requests).
    git config --global --add safe.directory "$PWD"
    # tini -s reaps orphaned test children, as an init would; nothing in the
    # step does, and some tests wait for a killed child to disappear. The
    # tests also run without the compiler variables the Nix shell exports
    # (AR=ar, CC=gcc, ...): Ubuntu sets none, and the redactor masks their
    # short values inside unrelated strings. The same goes for the stdenv and
    # CI-wrapper variables (name=nix-shell-env, outputs=out,
    # IN_NIX_SHELL=impure, NIX_BUILD_CORES=<the node's cores>,
    # XLAB_DEV_SHELL=full/js, CI_TEST_SCOPE, CI_TEST_LANE, ...): the redactor
    # masks short host values as whole tokens, so on rigel NIX_BUILD_CORES=24
    # turned "@types+node@24.13.3" into "@types+node@***REDACTED***.13.3"
    # (APP-1694).
    # nix-v1 mounts its scratch volume at /tmp, so the tests' temporary
    # directories sit on a different filesystem from /. Git then stops its
    # repository search at /tmp and reports "not a git repository (or any
    # parent up to mount point /)" instead of "(or any of the parent
    # directories)", which the server matches to recognise a plain directory.
    # Upstream's /tmp is on the root filesystem; let Git search across mounts
    # as it would there.
    as_test_user=(env -u AR -u AS -u CC -u CXX -u LD -u NM -u OBJCOPY -u OBJDUMP
      -u RANLIB -u READELF -u SIZE -u STRINGS -u STRIP
      "${ci_env_unsets[@]}"
      HOME="$test_root/home" TMPDIR="$test_root/tmp" GIT_DISCOVERY_ACROSS_FILESYSTEM=1
      "${postgres_tmpfs[@]}"
      setpriv --reuid=1000 --regid=1000 --clear-groups -- tini -s --)
  else
    if shm_fits_test_postgres; then
      echo "::: using /dev/shm for embedded Postgres test clusters"
      as_test_user=(env "${ci_env_unsets[@]}" PAPERCLIP_TEST_POSTGRES_TMPFS=1 GIT_DISCOVERY_ACROSS_FILESYSTEM=1)
    else
      as_test_user=(env "${ci_env_unsets[@]}")
    fi
  fi
}

if $run_static; then
  # The fork's own CI scripts (.xlab/*.py, intake-push.sh), one module per
  # process, several at a time (.xlab/run_xlab_tests.py). A change-scoped
  # pull request runs them only when it touches .xlab/, .tekton/ or a path
  # they read (ci_scope.py xlab-scripts-needed, APP-8312); lane and full runs
  # always do.
  xlab_scripts_rc=0
  if [ "$scope" = changed ] && [ "$ci_prechecks_done" = 1 ]; then
    xlab_scripts_rc=1
    echo "::: xlab-scripts already ran before re-entering the full toolchain"
  elif [ "$scope" = changed ]; then
    python3 -I .xlab/ci_scope.py xlab-scripts-needed "${CI_BASE_REF:?set CI_BASE_REF to the target branch ref}" ||
      xlab_scripts_rc=$?
  fi
  if [ "$xlab_scripts_rc" != 1 ]; then
    step xlab-scripts env PYTHONDONTWRITEBYTECODE=1 python3 .xlab/run_xlab_tests.py
  fi
fi

# A pull request whose pnpm manifests (pnpm-lock.yaml, pnpm-workspace.yaml,
# .npmrc, package.json files, patches/) no longer match .xlab/pnpm-deps.json
# fails here, before the docs-only fast-skip, and the failure prints the
# refreshed file to commit. A stale pin on xlab stops devshell-cache from
# publishing the pnpm store, and every later run then reinstalls about 7 GB
# from the registry; between 5 and 14 Dec 2026 only a push-pipeline warning
# said so (APP-6685).
if [ "$scope" = changed ] && [ "$ci_prechecks_done" != 1 ] && [ "${XLAB_PNPM_PIN_CHECK:-1}" != "0" ] && [ -x .xlab/pnpm_cache.sh ]; then
  pin_log=$(mktemp /tmp/ci-pnpm-pin.XXXXXX)
  if ! run_step_logged pnpm-pin "$pin_log" .xlab/pnpm_cache.sh check-pin --probe; then
    ci_failed_logs+=("$pin_log")
    ci_failed_repro_cmds+=(".xlab/pnpm_cache.sh compute-hash --write")
    exit 1
  fi
fi

scope_mode=full
tests=()
tc_packages=()
build_packages=()
standalone_dirs=()
needs_plugin_sdk_deps=true
needs_runner_ts_deps=true
needs_runner_rust=true

if [ "$scope" = changed ]; then
  : "${CI_BASE_REF:?set CI_BASE_REF to the target branch ref}"
  diff_base=$CI_BASE_REF
  if merge_base=$(git merge-base "$CI_BASE_REF" HEAD 2>/dev/null); then
    diff_base=$merge_base
  fi
  # Only check upstream release tags when non-doc/code files changed (skipping
  # the external GitHub fetch on docs/.xlab/.tekton-only PRs).
  initial_changed=$(git diff --name-only --no-renames "$diff_base" HEAD)
  if python3 -I -c '
import sys
sys.path.insert(0, ".xlab")
import ci_scope
paths = [line for line in sys.stdin.read().splitlines() if line]
sys.exit(0 if any(not ci_scope.is_non_code_path(p) for p in paths) else 1)
' <<<"$initial_changed"; then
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
    # that commit when it is on upstream master, in HEAD and not yet in the
    # base; it is newer than any release HEAD contains. Without this a
    # checkpoint selects nearly the whole suite, which cannot finish in one
    # pod's time.
    upstream_base=
    checkpoint=$(jq -r '.sha // empty' .xlab/upstream-checkpoint.json 2>/dev/null || true)
    if [[ "$checkpoint" =~ ^[0-9a-f]{40}$ ]]; then
      git fetch --quiet --no-tags --filter=blob:none https://github.com/paperclipai/paperclip.git \
        '+refs/heads/master:refs/ci/upstream-master'
      if git merge-base --is-ancestor "$checkpoint" refs/ci/upstream-master &&
        git merge-base --is-ancestor "$checkpoint" HEAD &&
        ! git merge-base --is-ancestor "$checkpoint" "$CI_BASE_REF"; then
        diff_base=$checkpoint
        upstream_base=$checkpoint
        echo "::: upstream checkpoint ${checkpoint:0:12}: selecting tests that differ from upstream master there"
      fi
    fi
    for release in "${releases[@]}"; do
      [ -z "$upstream_base" ] || break
      if git merge-base --is-ancestor "refs/ci/upstream-tags/${release}" HEAD &&
        ! git merge-base --is-ancestor "refs/ci/upstream-tags/${release}" "$CI_BASE_REF"; then
        diff_base="refs/ci/upstream-tags/${release}"
        echo "::: upstream intake of ${release}: selecting tests that differ from upstream's release"
        break
      fi
    done
  fi
  # --no-renames: a renamed test counts as added, and the diff never needs a
  # blob the partial clone lacks.
  mapfile -t tests < <(git diff --name-only --no-renames --diff-filter=AM "$diff_base" HEAD \
    | grep -E '\.test\.(ts|tsx|mts|js|mjs)$' || true)
  # A few sources decide behaviour that distant suites depend on; changing
  # one also runs the tests .xlab/ci-test-map.txt lists for it. A stale map
  # fails here rather than selecting fewer tests (even on docs/CI-only PRs).
  # (An assignment, not a process substitution: set -e sees its exit status.)
  mapped=$(python3 -I .xlab/ci_test_map.py "$diff_base")
  mapfile -t tests < <(
    {
      if [ ${#tests[@]} -gt 0 ]; then printf '%s\n' "${tests[@]}"; fi
      printf '%s\n' "$mapped"
    } | grep -v '^$' | sort -u || true
  )
  tests_tmp=$(mktemp)
  if [ ${#tests[@]} -gt 0 ]; then
    printf '%s\n' "${tests[@]}" >"$tests_tmp"
  fi
  scope_json=$(python3 -I .xlab/ci_scope.py plan "$diff_base" --tests-file "$tests_tmp")
  rm -f "$tests_tmp"
  scope_mode=$(jq -r '.mode' <<<"$scope_json")
  scope_reason=$(jq -r '.reason' <<<"$scope_json")
  if [ "$scope_mode" = skip ]; then
    echo "::: change-scoped PR fast-skip: ${scope_reason} (no install, typecheck, build or vitest needed)"
    exit 0
  fi
  mapfile -t tc_packages < <(jq -r '.typecheck_packages[]' <<<"$scope_json")
  mapfile -t build_packages < <(jq -r '.build_packages[]' <<<"$scope_json")
  mapfile -t standalone_dirs < <(jq -r '.standalone_dirs[]' <<<"$scope_json")
  needs_plugin_sdk_deps=$(jq -r '.needs_plugin_sdk_deps' <<<"$scope_json")
  needs_runner_ts_deps=$(jq -r '.needs_runner_ts_deps' <<<"$scope_json")
  needs_runner_rust=$(jq -r '.needs_runner_rust' <<<"$scope_json")
  needs_cargo=$(jq -r 'if has("needs_cargo") then .needs_cargo else (.mode == "full" or .needs_runner_rust) end' <<<"$scope_json")

  # .tekton/pull-request.yaml starts most pull requests in the lean #js shell
  # (no cargo, no GCC) from their changed paths alone (APP-8312). The plan is
  # the authority, tests selected through ci-test-map.txt included: full
  # scope builds and typechecks every workspace, the runner's among them,
  # runner_rust builds paperclip-runnerd, and some selected tests run cargo
  # themselves. Re-enter the full shell once rather than fail halfway.
  if [ "$needs_cargo" = true ] && ! command -v cargo >/dev/null 2>&1; then
    if [ "${XLAB_DEV_SHELL:-}" = js ] && [ "$ci_rust_reexec" != 1 ] && command -v nix >/dev/null 2>&1; then
      echo "::: ci-scope needs cargo (mode=${scope_mode}, runner_rust=${needs_runner_rust}) and this is the #js shell: re-running in nix develop path:./.xlab"
      trap - EXIT
      rm -rf "$digest_dir"
      exec env XLAB_CI_RUST_REEXEC=1 XLAB_CI_PRECHECKS_DONE=1 \
        nix develop path:./.xlab --command bash "$PWD/.xlab/ci.sh"
    fi
    ci_current_step=toolchain
    echo "error: ci-scope needs cargo (mode=${scope_mode}, runner_rust=${needs_runner_rust}: ${scope_reason}) but cargo is not on PATH (XLAB_DEV_SHELL=${XLAB_DEV_SHELL:-unset})" >&2
    echo "error: run .xlab/ci.sh in the full toolchain: nix develop path:./.xlab --command .xlab/ci.sh" >&2
    exit 1
  fi
fi

# Restore the pnpm store published to niks3 and install the way
# `.xlab/dev.sh install` does (.xlab/pnpm_install.sh): after an exact restore
# pnpm installs offline without lifecycle scripts and
# .xlab/postinstall_fast.mjs runs them in parallel; on a partial restore or a
# miss it is the plain frozen-lockfile install (APP-3537).
# shellcheck source=pnpm_install.sh
. .xlab/pnpm_install.sh
if [ "${XLAB_PNPM_CACHE:-1}" != "0" ] && [ -x .xlab/pnpm_cache.sh ]; then
  # In Tekton (nix-v1) the checkout is a 10Gi emptyDir and /tmp is the 20Gi
  # scratch volume. A store restored from a stale pin holds the old packages
  # and pnpm fetches the PR's own on top; with the Rust release build that
  # pushed the checkout past 10Gi and the kubelet evicted the pod (APP-1766).
  # Keep such a store on scratch; pnpm then copies into node_modules (about
  # 3.6GiB) instead of hardlinking. With a current pin the store is exact (or
  # a fresh registry install when niks3 lacks it), about the size of those
  # copies, so put it in the checkout and let pnpm hardlink: that saves
  # writing 3.6GiB of node_modules on every run (APP-6685).
  if $fhs_ci; then
    if .xlab/pnpm_cache.sh check-fresh 2>/dev/null; then
      default_store_dir=$PWD/.xlab/.cache/pnpm-store
    else
      default_store_dir=/tmp/ci-pnpm-store
    fi
  else
    default_store_dir=$PWD/.xlab/.cache/pnpm-store
  fi
  export npm_config_store_dir="${npm_config_store_dir:-$default_store_dir}"
  # xlab_pnpm_restore logs and returns 0 on a miss or error; the guard keeps a
  # restore problem from ever being reported as the CI failure.
  if ! step pnpm-cache xlab_pnpm_restore "$npm_config_store_dir"; then
    ci_current_step=""
    ci_failed_step=""
    ci_failed_code=0
    echo "::: pnpm-cache: restore failed; continuing with plain pnpm install" >&2
  fi
fi
step install xlab_pnpm_install

# Disk and memory the restored store costs the pod (APP-3537): the store and
# what node_modules adds on top of it (copied rather than hard-linked when the
# store is on /tmp scratch in Tekton), free space on the checkout's volume, and
# the cgroup's peak memory so far.
report_install_resources() {
  local store=${npm_config_store_dir:-} store_mib="-" nm_mib="-" free_mib="-" peak_mib="-" peak bytes
  # One du over both: node_modules files hard-linked from the store count
  # once, under the store, as they do on disk.
  if [ -n "$store" ] && [ -d "$store" ] && [ -d node_modules ]; then
    { read -r store_mib _; read -r nm_mib _; } < <(du -sm "$store" node_modules 2>/dev/null || true)
  fi
  free_mib=$(df -Pm . 2>/dev/null | awk 'NR==2 {print $4}' || true)
  for peak in /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory/memory.max_usage_in_bytes; do
    bytes=$(cat "$peak" 2>/dev/null || true)
    if [[ "$bytes" =~ ^[0-9]+$ ]]; then
      peak_mib=$((bytes / 1048576))
      break
    fi
  done
  echo "::: install resources: restore=${XLAB_PNPM_RESTORE_STATUS:-none} store=${store_mib:--}MiB node_modules_extra=${nm_mib:--}MiB volume_free=${free_mib:--}MiB memory_peak=${peak_mib}MiB"
}
report_install_resources || true
step preflight pnpm run preflight:workspace-links

declare -A standalone_installed=()
declare -A prebuilt_dist_packages=()

# Partition selected changed tests into vitest groups and apply optional sharding.
server_tests=()
other_workspace_tests=()
runner_pkg_tests=()
runner_e2e_tests=()
runner_e2e_node_tests=()
root_node_tests=()
script_node_tests=()
declare -A standalone_tests=()
partition_changed_tests() {
  local members file dir
  mapfile -t members < <(pnpm m ls --depth -1 --json | jq -r '.[].path')
  server_tests=()
  other_workspace_tests=()
  runner_pkg_tests=()
  runner_e2e_tests=()
  runner_e2e_node_tests=()
  root_node_tests=()
  script_node_tests=()
  standalone_tests=()
  for file in "${tests[@]}"; do
    # tests/runner-e2e, packages/paperclip-runner, and scripts/ are not root
    # vitest projects (vitest.config.ts omits them), so the root run drops
    # their files (APP-1274 / APP-4152 / APP-4906). Run each under its own
    # runner.
    case $file in
      packages/paperclip-runner/*)
        if [[ "$file" == *.mjs ]] && grep -qE "from ['\"]node:test['\"]" "$file"; then
          root_node_tests+=("$file")
        else
          runner_pkg_tests+=("${file#packages/paperclip-runner/}")
        fi
        continue
        ;;
      tests/runner-e2e/*)
        if grep -qE "from ['\"]node:test['\"]" "$file"; then
          runner_e2e_node_tests+=("$file")
        else
          runner_e2e_tests+=("$file")
        fi
        continue
        ;;
      scripts/*)
        if grep -qE "from ['\"]node:test['\"]" "$file"; then
          script_node_tests+=("$file")
          continue
        fi
        ;;
    esac
    dir=$(dirname "$file")
    while [ "$dir" != . ] && [ ! -f "$dir/package.json" ]; do dir=$(dirname "$dir"); done
    # node:test files outside every package (scripts/__tests__ and the like)
    # belong to no vitest project: vitest given only those exits "No test
    # files found" (APP-3300). They run under node, as test:release-registry
    # runs them.
    if [ "$dir" = . ] && grep -qE "from ['\"]node:test['\"]" "$file"; then
      root_node_tests+=("$file")
    elif [ "$dir" != . ] && ! printf '%s\n' "${members[@]}" | grep -qxF "$PWD/$dir"; then
      standalone_tests[$dir]+="${file#"$dir"/}"$'\n'
    elif [[ "$file" == server/* ]]; then
      server_tests+=("$file")
    else
      other_workspace_tests+=("$file")
    fi
  done
  if (( shard_total > 1 )); then
    shard_array server_tests "$shard_index" "$shard_total"
    shard_array other_workspace_tests "$shard_index" "$shard_total"
    if (( shard_index != 1 )); then
      runner_pkg_tests=()
      runner_e2e_tests=()
      runner_e2e_node_tests=()
      root_node_tests=()
      script_node_tests=()
      standalone_tests=()
    fi
    echo "::: test shard ${shard_index}/${shard_total}: server=${#server_tests[@]} workspaces=${#other_workspace_tests[@]}"
  fi
}

# Retry a failed changed test once, as upstream's PR lane does
# (scripts/ci/vitest-retry.mjs): the first test in a file pays the cold Vite
# transform of its imports inside its own timeout, which a loaded node pushes
# past vitest's 5s default. The root config's retry reporter names every pass
# that needed the retry. PAPERCLIP_VITEST_RETRY=0 turns it off.
vitest_retry=(--retry="${PAPERCLIP_VITEST_RETRY:-1}")

# Run changed vitest suites with JSON reporting for the CI failure digest.
# Uses explicit `|| return $?` so it works safely under `|| test_status=$?`.
run_changed_vitest_suites() {
  local rc=0 log_file
  # A retry does not cover hooks: cold route-graph beforeAll imports can cross
  # server/vitest.config.ts's 30s default (and even 60s when typecheck+build
  # overlap vitest on a 2-CPU pod). Read by server/vitest.config.ts; caller can
  # still override via PAPERCLIP_VITEST_HOOK_TIMEOUT_MS.
  export PAPERCLIP_VITEST_HOOK_TIMEOUT_MS="${PAPERCLIP_VITEST_HOOK_TIMEOUT_MS:-120000}"
  if [ ${#server_tests[@]} -gt 0 ]; then
    # server/vitest.config.ts runs one file at a time unless
    # PAPERCLIP_VITEST_MAX_WORKERS says otherwise, and test-affected spent
    # 416-967 s on 5-17 server files that way while typecheck and build had
    # finished (21 Dec 2026). Each file boots its own embedded Postgres, so
    # files can run side by side: two at a time on a >= 16 GiB cgroup when
    # there are at least two (APP-8312). Lanes, full runs (pnpm test:run),
    # smaller cgroups and an explicit caller value keep their own setting.
    local server_workers=()
    if [ "$scope" = changed ] && [ -z "${PAPERCLIP_VITEST_MAX_WORKERS:-}" ] &&
      [ ${#server_tests[@]} -ge 2 ] && $ci_large_memory; then
      server_workers=(PAPERCLIP_VITEST_MAX_WORKERS=2)
      echo "::: test server: ${#server_tests[@]} files, 2 at a time (cgroup memory limit ${ci_memory_limit_value})"
    fi
    log_file="$digest_dir/changed-server.log"
    rc=0
    run_step_logged "test server" "$log_file" "${as_test_user[@]}" env "${server_workers[@]}" pnpm exec vitest run "${vitest_retry[@]}" \
      --reporter=default --reporter=json --outputFile.json="$digest_dir/vitest-server.json" \
      "${server_tests[@]}" || rc=$?
    if [ "$rc" -ne 0 ]; then
      ci_failed_logs+=("$log_file")
      return "$rc"
    fi
  fi
  if [ ${#other_workspace_tests[@]} -gt 0 ]; then
    # Workspace projects outside server set no maxWorkers, so on a 32-core CI
    # node Vitest would otherwise spawn 31 forks inside a 2-CPU pod.
    log_file="$digest_dir/changed-workspaces.log"
    rc=0
    run_step_logged "test workspaces" "$log_file" "${as_test_user[@]}" \
      env VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-2}" pnpm exec vitest run "${vitest_retry[@]}" \
      --reporter=default --reporter=json --outputFile.json="$digest_dir/vitest-workspaces.json" \
      "${other_workspace_tests[@]}" || rc=$?
    if [ "$rc" -ne 0 ]; then
      ci_failed_logs+=("$log_file")
      return "$rc"
    fi
  fi
  if [ ${#runner_pkg_tests[@]} -gt 0 ]; then
    log_file="$digest_dir/changed-paperclip-runner.log"
    rc=0
    run_step_logged "test packages/paperclip-runner" "$log_file" "${as_test_user[@]}" \
      env VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-2}" \
      pnpm --dir packages/paperclip-runner exec vitest run "${vitest_retry[@]}" \
      --reporter=default --reporter=json --outputFile.json="$digest_dir/vitest-paperclip-runner.json" \
      "${runner_pkg_tests[@]}" || rc=$?
    if [ "$rc" -ne 0 ]; then
      ci_failed_logs+=("$log_file")
      return "$rc"
    fi
  fi
  if [ ${#runner_e2e_tests[@]} -gt 0 ]; then
    log_file="$digest_dir/changed-runner-e2e.log"
    rc=0
    run_step_logged "test runner-e2e" "$log_file" "${as_test_user[@]}" \
      env VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-2}" \
      pnpm exec vitest run "${vitest_retry[@]}" --config tests/runner-e2e/vitest.config.ts \
      --reporter=default --reporter=json --outputFile.json="$digest_dir/vitest-runner-e2e.json" \
      "${runner_e2e_tests[@]}" || rc=$?
    if [ "$rc" -ne 0 ]; then
      ci_failed_logs+=("$log_file")
      return "$rc"
    fi
  fi
  if [ ${#runner_e2e_node_tests[@]} -gt 0 ]; then
    log_file="$digest_dir/changed-runner-e2e-node.log"
    rc=0
    run_step_logged "test runner-e2e node" "$log_file" "${as_test_user[@]}" \
      node scripts/ci-profile/node-test.mjs "${runner_e2e_node_tests[@]}" || rc=$?
    if [ "$rc" -ne 0 ]; then
      ci_failed_logs+=("$log_file")
      return "$rc"
    fi
  fi
  if [ ${#root_node_tests[@]} -gt 0 ]; then
    log_file="$digest_dir/changed-root-node.log"
    rc=0
    run_step_logged "test root node" "$log_file" "${as_test_user[@]}" \
      node scripts/ci-profile/node-test.mjs "${root_node_tests[@]}" || rc=$?
    if [ "$rc" -ne 0 ]; then
      ci_failed_logs+=("$log_file")
      return "$rc"
    fi
  fi
  if [ ${#script_node_tests[@]} -gt 0 ]; then
    log_file="$digest_dir/changed-scripts-node.log"
    rc=0
    run_step_logged "test scripts node" "$log_file" "${as_test_user[@]}" \
      node scripts/ci-profile/node-test.mjs "${script_node_tests[@]}" || rc=$?
    if [ "$rc" -ne 0 ]; then
      ci_failed_logs+=("$log_file")
      return "$rc"
    fi
  fi
  if [ ${#standalone_tests[@]} -gt 0 ]; then
    local dir safe_dir
    local -a files=()
    for dir in "${!standalone_tests[@]}"; do
      mapfile -t files < <(printf '%s' "${standalone_tests[$dir]}")
      if [ -z "${standalone_installed[$dir]:-}" ]; then
        step "install $dir" "${as_test_user[@]}" \
          pnpm install --dir "$dir" --ignore-workspace --no-lockfile --no-frozen-lockfile || return $?
        "${as_test_user[@]}" node scripts/link-plugin-dev-sdk.mjs || return $?
      fi
      safe_dir=${dir//\//-}
      log_file="$digest_dir/changed-standalone-${safe_dir}.log"
      rc=0
      run_step_logged "test $dir" "$log_file" "${as_test_user[@]}" \
        env VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-2}" pnpm --dir "$dir" exec vitest run "${vitest_retry[@]}" \
        --reporter=default --reporter=json --outputFile.json="$digest_dir/vitest-standalone-${safe_dir}.json" \
        "${files[@]}" || rc=$?
      if [ "$rc" -ne 0 ]; then
        ci_failed_logs+=("$log_file")
        return "$rc"
      fi
    done
  fi
  return 0
}

# Run scoped typecheck + build. In parallel mode, prep-plugin-sdk,
# prep-runner-ts, and any dist-exporting packages have already been built
# synchronously, and @paperclipai/server typecheck invokes typecheck-layers.mjs
# directly so it does not re-emit packages/paperclip-runner/dist while vitest
# imports it.
server_typecheck_prefix="pnpm --filter @paperclipai/paperclip-runner run build:typescript && pnpm --filter @paperclipai/plugin-sdk ensure-build-deps && "
server_fast_typecheck_cmd=""
if [ -f server/package.json ]; then
  raw_server_tc=$(jq -r '.scripts.typecheck // ""' server/package.json)
  if [[ "$raw_server_tc" == "${server_typecheck_prefix}"* ]]; then
    server_fast_typecheck_cmd=${raw_server_tc#"$server_typecheck_prefix"}
  fi
fi

run_scoped_static_and_build() {
  local mode=$1 wc=$2 step_file=${3:-}
  local rc=0

  record_static_failure() {
    local step_name=$1 code=$2
    if [ -n "$step_file" ]; then
      printf '%s\n' "$step_name" >"$step_file"
    fi
    return "$code"
  }

  if $run_static; then
    if [ ${#tc_packages[@]} -gt 0 ]; then
      local has_server_tc=false pkg
      for pkg in "${tc_packages[@]}"; do
        if [ "$pkg" = "@paperclipai/server" ]; then
          has_server_tc=true
          break
        fi
      done
      if $has_server_tc && [ "${XLAB_TYPECHECK_CACHE:-1}" != "0" ] && [ -x .xlab/typecheck_cache.sh ]; then
        XLAB_TYPECHECK_CACHE_LOCAL_SAVE=0 .xlab/typecheck_cache.sh restore --fallback-ok --base "${diff_base:-HEAD}" || true
      fi
      if $has_server_tc && [ -n "$server_fast_typecheck_cmd" ] && [ "$needs_plugin_sdk_deps" = true ] && [ "$needs_runner_ts_deps" = true ] && [ "$needs_runner_rust" != true ]; then
        local other_tc_filters=()
        for pkg in "${tc_packages[@]}"; do
          if [ "$pkg" != "@paperclipai/server" ]; then
            other_tc_filters+=(--filter "$pkg")
          fi
        done
        if [ ${#other_tc_filters[@]} -gt 0 ]; then
          step typecheck env PAPERCLIP_TYPECHECK_LOW_MEMORY="$typecheck_low_memory" \
            pnpm --workspace-concurrency="$wc" "${other_tc_filters[@]}" typecheck || {
            rc=$?; record_static_failure "typecheck" "$rc"; return "$rc"
          }
        fi
        local server_tc_cmd=$server_fast_typecheck_cmd server_tc_low_memory=$typecheck_fallback_low_memory
        if [ "$server_tc_cmd" = "$server_layer_typecheck_cmd" ]; then
          server_tc_low_memory=$typecheck_low_memory
          if [ "$typecheck_low_memory" = 0 ]; then
            server_tc_cmd="$server_tc_cmd --checkers 2"
          fi
        fi
        echo "::: typecheck @paperclipai/server: PAPERCLIP_TYPECHECK_LOW_MEMORY=${server_tc_low_memory} ${server_tc_cmd} (cgroup memory limit ${ci_memory_limit_value})"
        step "typecheck @paperclipai/server" env PAPERCLIP_TYPECHECK_LOW_MEMORY="$server_tc_low_memory" \
          bash -euo pipefail -c 'cd server && eval "$1"' _ "$server_tc_cmd" || {
          rc=$?; record_static_failure "typecheck @paperclipai/server" "$rc"; return "$rc"
        }
      else
        local tc_filters=() tc_low_memory=$typecheck_low_memory
        for pkg in "${tc_packages[@]}"; do
          tc_filters+=(--filter "$pkg")
          # server/package.json's own typecheck does not cap --checkers.
          if [ "$pkg" = "@paperclipai/server" ]; then
            tc_low_memory=$typecheck_fallback_low_memory
          fi
        done
        step typecheck env PAPERCLIP_TYPECHECK_LOW_MEMORY="$tc_low_memory" \
          pnpm --workspace-concurrency="$wc" "${tc_filters[@]}" typecheck || {
          rc=$?; record_static_failure "typecheck" "$rc"; return "$rc"
        }
      fi
    else
      echo "::: typecheck skipped: no workspace packages affected"
    fi
  fi

  if [ ${#build_packages[@]} -gt 0 ]; then
    local other_build_filters=() has_server_build=false has_runner_build=false pkg
    for pkg in "${build_packages[@]}"; do
      if [ -n "${prebuilt_dist_packages[$pkg]:-}" ]; then
        continue
      fi
      if [ "$pkg" = "@paperclipai/server" ]; then
        has_server_build=true
      else
        if [ "$pkg" = "@paperclipai/paperclip-runner" ]; then
          has_runner_build=true
        fi
        other_build_filters+=(--filter "$pkg")
      fi
    done
    if [ ${#other_build_filters[@]} -gt 0 ]; then
      step build env PAPERCLIP_TSC_EMIT_ONLY=1 \
        pnpm --workspace-concurrency="$wc" "${other_build_filters[@]}" build || {
        rc=$?; record_static_failure "build" "$rc"; return "$rc"
      }
    fi
    if [ "$needs_runner_rust" = true ] && ! $has_runner_build && ! $has_server_build; then
      step "build @paperclipai/paperclip-runner" pnpm --filter @paperclipai/paperclip-runner build || {
        rc=$?; record_static_failure "build @paperclipai/paperclip-runner" "$rc"; return "$rc"
      }
    fi
    if $has_server_build; then
      local server_fast_cmd=""
      if [ "$needs_runner_rust" = true ]; then
        step "build @paperclipai/server" env PAPERCLIP_TSC_EMIT_ONLY=1 \
          pnpm --filter @paperclipai/server build || {
          rc=$?; record_static_failure "build @paperclipai/server" "$rc"; return "$rc"
        }
      elif server_fast_cmd=$(python3 -I .xlab/ci_scope.py server-fast-build-cmd); then
        step "build @paperclipai/server (runner rust unchanged)" \
          env PAPERCLIP_TSC_EMIT_ONLY=1 bash -euo pipefail -c 'cd server && eval "$1"' _ "$server_fast_cmd" || {
          rc=$?; record_static_failure "build @paperclipai/server (runner rust unchanged)" "$rc"; return "$rc"
        }
      else
        step "build @paperclipai/server" env PAPERCLIP_TSC_EMIT_ONLY=1 \
          pnpm --filter @paperclipai/server build || {
          rc=$?; record_static_failure "build @paperclipai/server" "$rc"; return "$rc"
        }
      fi
    fi
  else
    echo "::: build skipped: no workspace packages affected"
  fi
  return 0
}

if [ "$scope" = changed ] && [ "$scope_mode" = scoped ]; then
  if [ "$needs_plugin_sdk_deps" = true ]; then
    step prep-plugin-sdk pnpm --filter @paperclipai/plugin-sdk ensure-build-deps
  fi
  if [ "$needs_runner_ts_deps" = true ] && [ "$needs_runner_rust" != true ]; then
    step prep-runner-ts pnpm --filter @paperclipai/paperclip-runner run build:typescript
  fi

  # Overlap typecheck+build with vitest on a single pod when safe: vitest
  # executes workspace .ts directly and only needs the prep steps above, so
  # overlapping the ~4m typecheck with the ~4m server tests cuts wall time
  # without paying a second cold install/pod startup.
  use_parallel=false
  if [[ "$parallel_typecheck_and_test" =~ ^(1|true)$ ]] \
    && [ "$needs_runner_rust" != true ] \
    && [ ${#tests[@]} -gt 0 ] \
    && [ ${#standalone_dirs[@]} -eq 0 ]; then
    has_static_or_build=false
    if ($run_static && [ ${#tc_packages[@]} -gt 0 ]) || [ ${#build_packages[@]} -gt 0 ]; then
      has_static_or_build=true
    fi
    server_tc_safe=true
    if [ ${#tc_packages[@]} -gt 0 ]; then
      for pkg in "${tc_packages[@]}"; do
        if [ "$pkg" = "@paperclipai/server" ]; then
          if [ "$needs_plugin_sdk_deps" != true ] || [ "$needs_runner_ts_deps" != true ] || [ -z "$server_fast_typecheck_cmd" ]; then
            server_tc_safe=false
          fi
          break
        fi
      done
    fi
    if $has_static_or_build && $server_tc_safe; then
      use_parallel=true
    fi
  fi

  if $use_parallel; then
    # Build any dist-exporting package synchronously before forking so build
    # never overwrites dist/*.js while vitest is importing it.
    if [ ${#build_packages[@]} -gt 0 ]; then
      for dist_pkg in "@paperclipai/plugin-sdk" "@paperclipai/paperclip-eval-kernel"; do
        for pkg in "${build_packages[@]}"; do
          if [ "$pkg" = "$dist_pkg" ]; then
            step "build ${dist_pkg} (pre-parallel)" env PAPERCLIP_TSC_EMIT_ONLY=1 \
              pnpm --filter "$dist_pkg" build
            prebuilt_dist_packages[$dist_pkg]=1
            break
          fi
        done
      done
    fi

    prepare_test_user
    partition_changed_tests

    parallel_static_log="$digest_dir/parallel-static.log"
    parallel_static_step_file="$digest_dir/parallel-static-failed-step.txt"
    parallel_wc=${CI_PARALLEL_WORKSPACE_CONCURRENCY:-1}
    echo "::: overlapping typecheck+build (workspace-concurrency=${parallel_wc}) with vitest"
    (
      trap - EXIT
      exec >"$parallel_static_log" 2>&1
      run_scoped_static_and_build parallel "$parallel_wc" "$parallel_static_step_file"
    ) &
    parallel_static_pid=$!

    test_status=0
    run_changed_vitest_suites || test_status=$?

    static_status=0
    wait "$parallel_static_pid" || static_status=$?
    parallel_static_pid=""

    echo "::: --- parallel typecheck+build output ---"
    cat "$parallel_static_log"
    echo "::: --- end parallel typecheck+build output ---"

    if [ "$static_status" -ne 0 ] && [ "$test_status" -ne 0 ]; then
      static_step=$(cat "$parallel_static_step_file" 2>/dev/null || echo "typecheck/build")
      ci_failed_step="${static_step} + ${ci_failed_step:-test}"
      ci_failed_logs+=("$parallel_static_log")
      exit "$test_status"
    elif [ "$static_status" -ne 0 ]; then
      ci_failed_step=$(cat "$parallel_static_step_file" 2>/dev/null || echo "typecheck/build")
      ci_failed_logs+=("$parallel_static_log")
      exit "$static_status"
    elif [ "$test_status" -ne 0 ]; then
      exit "$test_status"
    fi
    exit 0
  fi

  run_scoped_static_and_build sequential "$workspace_concurrency"
  for dir in "${standalone_dirs[@]}"; do
    step "install $dir" pnpm install --dir "$dir" --ignore-workspace --no-lockfile --no-frozen-lockfile
    node scripts/link-plugin-dev-sdk.mjs
    standalone_installed[$dir]=1
    if jq -e '.scripts.typecheck != null' "$dir/package.json" >/dev/null 2>&1; then
      step "typecheck $dir" pnpm --dir "$dir" run typecheck
    fi
    if jq -e '.scripts.build != null' "$dir/package.json" >/dev/null 2>&1; then
      step "build $dir" pnpm --dir "$dir" run build
    fi
  done
else
  if $run_static; then
    if [ "${XLAB_TYPECHECK_CACHE:-1}" != "0" ] && [ -x .xlab/typecheck_cache.sh ]; then
      XLAB_TYPECHECK_CACHE_LOCAL_SAVE=0 .xlab/typecheck_cache.sh restore --fallback-ok --base "${diff_base:-HEAD}" || true
    fi
    # Every workspace, the server's uncapped typecheck among them.
    step typecheck env PAPERCLIP_TYPECHECK_LOW_MEMORY="$typecheck_fallback_low_memory" \
      pnpm -r --workspace-concurrency="$workspace_concurrency" typecheck
  fi
  step build env PAPERCLIP_TSC_EMIT_ONLY=1 \
    pnpm -r --workspace-concurrency="$workspace_concurrency" build
fi

if [ "$scope" = changed ] && [ ${#tests[@]} -eq 0 ]; then
  echo "::: test skipped: the change adds or edits no test files"
  exit 0
fi

prepare_test_user

# Pull requests run the test files they add or change. Import-graph selection
# (vitest --changed) still picks most of the suite for any server change, and
# the full suite takes hours on one pod, so it runs nightly from
# .xlab/tekton/test-full.yaml, spread over lanes, and before a deploy.
if [ "$scope" = changed ]; then
  partition_changed_tests
  run_changed_vitest_suites
elif [ "$scope" = lane ]; then
  # The shards are upstream's PR-lane shards, which run with one Vitest retry
  # (scripts/ci/vitest-retry.mjs reads this; it defaults to 0 outside GitHub's
  # PR workflow). Lanes share a node, so give them the same safety net.
  export PAPERCLIP_VITEST_RETRY="${PAPERCLIP_VITEST_RETRY:-1}"
  # A retry does not cover hooks: a server beforeAll that reloads the route
  # graph cold can cross the 30s hookTimeout on a shared node. Read by
  # server/vitest.config.ts.
  export PAPERCLIP_VITEST_HOOK_TIMEOUT_MS="${PAPERCLIP_VITEST_HOOK_TIMEOUT_MS:-60000}"
  # Same for a test: heartbeat-stale-queue-invalidation's serialized issue
  # claims take ~5s idle and 9-15s loaded, and cross 30s on the shared node
  # (pr-test-full-l65ds). Lanes only; local and PR runs keep 30s.
  export PAPERCLIP_VITEST_TEST_TIMEOUT_MS="${PAPERCLIP_VITEST_TEST_TIMEOUT_MS:-60000}"
  # Upstream's dot-runner.test.ts builds release paperclip-runnerd in its
  # beforeAll, with a 300s limit. The build step above compiled it as root;
  # the shards run as the test user, with their own HOME (cargo registry) and
  # without the Nix compiler variables, so cargo rebuilds nearly every crate
  # inside the hook and, on a shared node, times out (pr-test-full-47qzz,
  # 8/20). Build it once as the test user before the lane whose shards
  # include that file, so the hook finds it current. Not fatal: the test
  # still builds it itself.
  if command -v cargo >/dev/null 2>&1 && lane_runs_dot_runner; then
    step "prebuild paperclip-runnerd as the test user" "${as_test_user[@]}" \
      cargo build --release --locked \
      --manifest-path packages/paperclip-runner/runner/Cargo.toml \
      -p paperclip-runner-core --bin paperclip-runnerd || ci_failed_step=""
  fi
  # Every shard runs even after one fails, so one failure cannot hide the
  # rest (pnpm test:run stops at its first failed group). Each shard's output
  # is teed into $digest_dir so the EXIT trap failure digest always receives
  # Vitest test failures, crash excerpts, and exact repro commands.
  failed=()
  shard_idx=0
  for entry in "${lane_steps[@]}"; do
    [ "$entry" != static ] || continue
    shard_idx=$((shard_idx + 1))
    label=${entry%%$'\t'*}
    shard_cmd_str=${entry#*$'\t'}
    read -ra shard_command <<<"$shard_cmd_str"
    safe_label=$(printf '%s' "$label" | tr -cs 'A-Za-z0-9._-' '-')
    shard_log="$digest_dir/shard-${shard_idx}-${safe_label}.log"
    if ! run_step_logged "test ${label}" "$shard_log" "${as_test_user[@]}" "${shard_command[@]}"; then
      failed+=("$label")
      ci_failed_logs+=("$shard_log")
      ci_failed_repro_cmds+=(".xlab/dev.sh run ${shard_cmd_str}")
    fi
  done
  if [ ${#failed[@]} -gt 0 ]; then
    printf '::: failed shard: %s\n' "${failed[@]}"
    ci_failed_shards=("${failed[@]}")
    ci_failed_step="lane ${CI_TEST_LANE}"
    exit 1
  fi
else
  full_log="$digest_dir/full-test.log"
  full_rc=0
  run_step_logged test "$full_log" "${as_test_user[@]}" pnpm test:run || full_rc=$?
  if [ "$full_rc" -ne 0 ]; then
    ci_failed_logs+=("$full_log")
    ci_failed_repro_cmds+=(".xlab/dev.sh run pnpm test:run")
    exit "$full_rc"
  fi
fi

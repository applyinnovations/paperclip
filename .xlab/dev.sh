#!/usr/bin/env bash
# One command for agents and humans to run Paperclip checks in the .xlab
# toolchain, with nothing to set up first:
#
#   .xlab/dev.sh test <file|dir>... [-- <vitest args>]   targeted vitest
#   .xlab/dev.sh typecheck [package-dir|name]...         typecheck (default:
#                                                        packages you changed)
#   .xlab/dev.sh pr-check [--base <ref>]                 local PR gate (mirrors CI)
#   .xlab/dev.sh retry-failed [-- <vitest args>]         re-run last failed tests
#   .xlab/dev.sh install-hooks                           install git pre-push gate
#   .xlab/dev.sh runnerd                                 build paperclip-runnerd
#   .xlab/dev.sh run <command>...                        any command, same env
#   .xlab/dev.sh install                                 only prepare
#   .xlab/dev.sh                                         interactive shell
#
# It enters `nix develop ./.xlab` itself (substituted from niks3, nothing
# compiles), installs dependencies only when a manifest or the lockfile
# changed, and never runs the full `pnpm build`: workspace packages export
# their TypeScript sources, so vitest needs no build. The Rust
# paperclip-runnerd is built only by `runnerd` (or XLAB_DEV_RUNNERD=1), for
# the few suites that start the real binary. See .xlab/README.md "Running
# tests locally".
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

# Agent sandboxes set BASH_ENV to a file that resets PATH, so every
# non-interactive bash (this script under `nix develop --command`, and the
# shells tests spawn) would lose the toolchain. Drop it for everything below.
unset BASH_ENV

# Restore caller TMPDIR after re-execing through `nix develop` (APP-3258).
if [ -n "${XLAB_DEV_OUTER_TMPDIR:-}" ]; then
  if [ "${TMPDIR:-}" != "$XLAB_DEV_OUTER_TMPDIR" ] && [ -d "${TMPDIR:-}" ]; then
    # Nothing has used the per-call directory yet; drop it while it is empty.
    rmdir "$TMPDIR" 2>/dev/null || true
  fi
  export TMPDIR=$XLAB_DEV_OUTER_TMPDIR TMP=$XLAB_DEV_OUTER_TMPDIR TEMP=$XLAB_DEV_OUTER_TMPDIR TEMPDIR=$XLAB_DEV_OUTER_TMPDIR
  unset XLAB_DEV_OUTER_TMPDIR
fi

log() { printf '::: %s\n' "$*" >&2; }

# First native (non-#!) `git` binary on PATH when the first `git` on PATH is a
# wrapper script. Prints nothing when `git` already resolves to a binary or no
# binary `git` exists on PATH.
find_native_git_when_wrapped() {
  local remaining="${PATH}:" dir candidate magic abs_dir seen_wrapper=false
  while [ -n "$remaining" ]; do
    dir=${remaining%%:*}
    remaining=${remaining#*:}
    [ -n "$dir" ] || dir=.
    candidate="$dir/git"
    if [ -f "$candidate" ] && [ -x "$candidate" ]; then
      if ! magic=$({ head -c2 "$candidate" | tr '\0' '?'; } 2>/dev/null); then
        seen_wrapper=true
        continue
      fi
      if [ "$magic" = '#!' ]; then
        seen_wrapper=true
        continue
      fi
      if [ "$seen_wrapper" = true ]; then
        abs_dir=$(cd -- "$dir" 2>/dev/null && pwd) || continue
        printf '%s/git\n' "${abs_dir%/}"
      fi
      return 0
    fi
  done
  return 0
}

# Run a command with a native `git` symlink prepended to PATH when the first
# `git` on PATH is a wrapper script (#!). Preserves every directory and other
# tool on PATH in its original order (e.g., when a profile bin dir holds both a
# git wrapper and python3). Agent sandboxes put a node `git` launcher first on
# PATH that costs ~60 ms per call and asks the credential broker for commands
# outside its local list (commit, tag, merge...). The .xlab unit tests make
# thousands of git calls in throwaway repositories that never talk to a remote:
# with the launcher the suite took 254-727 s in sandboxes against 55 s in CI,
# and 63 s without it (APP-4880). Same binary-vs-wrapper rule as
# xlab_test_git.real_git(); leaves PATH unchanged when `git` is already a binary
# or no binary `git` exists on PATH.
run_with_native_git() {
  local native_git tmp_base
  native_git=$(find_native_git_when_wrapped)
  if [ -z "$native_git" ]; then
    "$@"
    return $?
  fi
  tmp_base=${TMPDIR:-/tmp}
  (
    shim_dir=$(mktemp -d "${tmp_base%/}/xlab-native-git.XXXXXX") || exit 1
    cleanup() { rm -rf -- "$shim_dir"; }
    trap cleanup EXIT
    trap 'cleanup; exit 130' INT
    trap 'cleanup; exit 143' TERM
    ln -s -- "$native_git" "$shim_dir/git" || exit 1
    PATH="$shim_dir:$PATH" "$@"
  )
}

has_toolchain() {
  local need_rust=${1:-false}
  # XLAB_GLIBC alone is not enough: an interactive `nix develop` shell keeps
  # it even after something reset PATH.
  if [ "$need_rust" = true ]; then
    [ -n "${XLAB_GLIBC:-}" ] && command -v cargo >/dev/null 2>&1 && command -v lsof >/dev/null 2>&1
  else
    [ -n "${XLAB_GLIBC:-}" ] && command -v lsof >/dev/null 2>&1
  fi
}

needs_rust_for_args() {
  local cmd=${1:-}
  if [ "${XLAB_DEV_RUNNERD:-0}" = 1 ] || [ "${XLAB_DEV_RUST:-0}" = 1 ] || [ "${XLAB_DEV_NEED_RUST:-0}" = 1 ]; then
    return 0
  fi
  case $cmd in
    runnerd) return 0 ;;
    run)
      case "${2:-}" in
        cargo | rustc | rustfmt) return 0 ;;
      esac
      ;;
    typecheck)
      if changed_files | grep -qE "^${runner_dir}/runner/"; then return 0; fi
      ;;
  esac
  return 1
}

enter_toolchain() {
  local need_rust=false
  if needs_rust_for_args "$@"; then need_rust=true; fi
  if has_toolchain "$need_rust"; then return 0; fi
  if ! command -v nix >/dev/null 2>&1; then
    echo "dev.sh: nix is not on PATH; it is in every agent-runtime image and CI image" >&2
    exit 127
  fi
  # path: makes the flake's source .xlab alone. As a plain path inside the
  # git checkout, Nix copies the whole repository (15,000 files) into the
  # store first, and again after every edit, which also misses the eval
  # cache: 14 s cold and 5 s per edit, against 1.5 s and 1.2 s this way.
  # nix develop points TMPDIR at a new /tmp/nix-shell.XXXXXX on every call
  # and never removes it. Caches keyed under os.tmpdir() (the migrated
  # embedded-Postgres template, Node's compile cache) were then rebuilt on
  # every run, adding 10-20 s to each DB suite, and ~94 MB was left behind
  # per run. Remember the caller's TMPDIR so the toolchain can restore it.
  export XLAB_DEV_OUTER_TMPDIR=${TMPDIR:-/tmp}
  local flake_ref="path:$root/.xlab#js"
  if [ "$need_rust" = true ]; then
    flake_ref="path:$root/.xlab"
  fi
  exec nix develop "$flake_ref" --command "$root/.xlab/dev.sh" "$@"
}

cache_dir=$root/.xlab/.cache
vitest_json_file=$cache_dir/last-vitest.json
failed_tests_file=$cache_dir/failed-tests.txt
pr_check_stamp_file=$cache_dir/pr-check.passed
dev_loop_py=$root/.xlab/dev_loop.py

# Tests and checks run with a clean environment, as on upstream's runners.
# Agent sandboxes export provider variables set to empty strings
# (OPENAI_BASE_URL= fails @ai-sdk/openai at import, so whole server suites
# error before a test runs), PAPERCLIP_* run context the server reads, and
# credentials no test should see. Only the toolchain and cache variables pass.
clean_env() {
  local keep=(PATH HOME USER LANG LC_ALL TERM TMPDIR TZ CI NO_COLOR FORCE_COLOR
    XDG_CACHE_HOME XDG_CONFIG_HOME XDG_DATA_HOME COREPACK_HOME COREPACK_ENABLE_DOWNLOAD_PROMPT
    COREPACK_ENABLE_AUTO_PIN npm_config_store_dir npm_config_cache npm_config_nodedir CARGO_HOME CARGO_TARGET_DIR
    NIX_LD NIX_LD_LIBRARY_PATH NIX_SSL_CERT_FILE SSL_CERT_FILE XLAB_GLIBC XLAB_LIBSTDCXX XLAB_DEV_SHELL
    PAPERCLIP_VITEST_MAX_WORKERS PAPERCLIP_TEST_POSTGRES_TEMPLATE PAPERCLIP_TYPECHECK_LOW_MEMORY
    PAPERCLIP_TSC_EMIT_ONLY VITEST_MAX_WORKERS CI_WORKSPACE_CONCURRENCY)
  local args=() name
  for name in "${keep[@]}"; do
    if [ -n "${!name+x}" ]; then args+=("$name=${!name}"); fi
  done
  env -i "${args[@]}" "$@"
}

# Caches shared by every checkout in this sandbox (and kept between runs
# wherever $XDG_CACHE_HOME or npm_config_store_dir is a persistent volume).
cache_root=${XDG_CACHE_HOME:-$HOME/.cache}
export COREPACK_HOME=${COREPACK_HOME:-$cache_root/corepack}
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
# Compiler variables from the Nix shell (AR=ar, CC=gcc, ...) are not set on
# upstream's runners, and the redactor masks their short values inside
# unrelated strings (see ci.sh).
unset AR AS CC CXX LD NM OBJCOPY OBJDUMP RANLIB READELF SIZE STRINGS STRIP

# Prebuilt npm binaries (embedded Postgres, opencode) name the FHS loader.
# Agent images ship nix-ld there; CI's nixos/nix image has nothing, and ci.sh
# links it as root. Here we can only explain.
ensure_fhs_loader() {
  if [ ! -e /lib64/ld-linux-x86-64.so.2 ]; then
    if [ -w / ] && [ -n "${XLAB_GLIBC:-}" ]; then
      mkdir -p /lib64 && ln -s "$XLAB_GLIBC/lib/ld-linux-x86-64.so.2" /lib64/ld-linux-x86-64.so.2
    else
      echo "dev.sh: /lib64/ld-linux-x86-64.so.2 is missing and / is read-only;" \
        "embedded Postgres cannot start. Use an agent-runtime image (it ships nix-ld)." >&2
      exit 1
    fi
  fi
}

# Install when the lockfile or any manifest changed since the last install in
# this checkout (a no-op `pnpm install` still walks 1,300 packages). The
# fingerprint is over the files' current contents, tracked or new, staged or
# not, so an edit invalidates it before it is committed.
install_inputs() {
  local f
  git ls-files -z --cached --others --exclude-standard -- \
    pnpm-lock.yaml pnpm-workspace.yaml .npmrc package.json '**/package.json' 'patches/**' \
    | LC_ALL=C sort -zu \
    | while IFS= read -r -d '' f; do
        # A deleted tracked file is listed but has nothing to hash; its
        # absence still changes the fingerprint.
        if [ -f "$f" ]; then printf '%s %s\n' "$(sha256sum <"$f" | cut -d' ' -f1)" "$f"; fi
      done \
    | sha256sum | cut -d' ' -f1
}
stamp=node_modules/.xlab-dev-install
plugin_deps_built=false
ensure_install() {
  local want
  want=$(install_inputs)
  if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$want" ]; then return; fi
  local start=$SECONDS restore_status="" status_file=""
  if [ "${XLAB_PNPM_CACHE:-1}" != "0" ] && [ -x "$root/.xlab/pnpm_cache.sh" ]; then
    status_file=$(mktemp "${TMPDIR:-/tmp}/xlab-pnpm-status.XXXXXX" 2>/dev/null || true)
    XLAB_PNPM_RESTORE_STATUS_FILE="$status_file" \
      "$root/.xlab/pnpm_cache.sh" restore --fallback-ok "${npm_config_store_dir:-}" || \
      log "pnpm-cache restore failed; falling back to plain pnpm install"
    if [ -n "$status_file" ] && [ -f "$status_file" ]; then
      restore_status=$(cat "$status_file" 2>/dev/null || true)
      rm -f "$status_file" 2>/dev/null || true
    fi
  fi
  if [ "$restore_status" = exact ] && [ "${XLAB_FAST_INSTALL:-1}" != "0" ] && [ -f "$root/.xlab/postinstall_fast.mjs" ]; then
    log "pnpm install (exact niks3 store restored; offline fast-path)"
    pnpm install --frozen-lockfile --offline --no-verify-store-integrity --ignore-scripts
    # Run dependency/workspace postinstalls + workspace symlink repair in
    # parallel with building @paperclipai/shared + @paperclipai/plugin-sdk dist/.
    node "$root/.xlab/postinstall_fast.mjs" &
    local post_pid=$!
    local plugin_pid=""
    if [ -f "$root/scripts/ensure-plugin-build-deps.mjs" ]; then
      node "$root/scripts/ensure-plugin-build-deps.mjs" &
      plugin_pid=$!
    fi
    local post_rc=0 plugin_rc=0
    wait "$post_pid" || post_rc=$?
    if [ -n "$plugin_pid" ]; then
      wait "$plugin_pid" || plugin_rc=$?
    fi
    if [ "$post_rc" -ne 0 ]; then return "$post_rc"; fi
    if [ "$plugin_rc" -ne 0 ]; then return "$plugin_rc"; fi
    [ -n "$plugin_pid" ] && plugin_deps_built=true
  else
    log "pnpm install (lockfile or manifests changed)"
    pnpm install --frozen-lockfile --prefer-offline
    # Upstream's test:run checks the workspace symlinks before vitest.
    if [ -f "$root/.xlab/postinstall_fast.mjs" ]; then
      node "$root/.xlab/postinstall_fast.mjs" --links-only
    else
      node cli/node_modules/tsx/dist/cli.mjs scripts/ensure-workspace-package-links.ts
    fi
  fi
  mkdir -p node_modules
  echo "$want" >"$stamp"
  log "pnpm install done in $((SECONDS - start))s"
}

# Embedded Postgres' bundled ICU wants the distribution's libstdc++, and its
# binaries look in their own lib directory first (ci.sh does the same).
link_postgres_libstdcxx() {
  local lib
  if [ -z "${XLAB_LIBSTDCXX:-}" ]; then return; fi
  for lib in node_modules/.pnpm/@embedded-postgres+linux-x64@*/node_modules/@embedded-postgres/linux-x64/native/lib; do
    # Repoint a link left by an older toolchain (its store path may be gone).
    if [ -d "$lib" ] && [ "$(readlink "$lib/libstdc++.so.6" 2>/dev/null)" != "$XLAB_LIBSTDCXX" ]; then
      ln -sfn "$XLAB_LIBSTDCXX" "$lib/libstdc++.so.6"
    fi
  done
}

runner_dir=packages/paperclip-runner
build_runnerd() {
  local bin=$runner_dir/dist/bin/paperclip-runnerd newest
  # Rebuild only when a Rust source, manifest or the lockfile is newer than
  # the staged binary.
  if [ -x "$bin" ]; then
    newest=$(find "$runner_dir/runner" -path "$runner_dir/runner/target" -prune -o \
      -type f \( -name '*.rs' -o -name 'Cargo.toml' -o -name 'Cargo.lock' \) -newer "$bin" -print -quit)
    if [ -z "$newest" ]; then
      log "paperclip-runnerd is up to date"
      return
    fi
  fi
  local start=$SECONDS
  log "building paperclip-runnerd (release)"
  cargo build --release --manifest-path "$runner_dir/runner/Cargo.toml" --locked -p paperclip-runner-core --bin paperclip-runnerd
  node "$runner_dir/scripts/stage-runner-binary.mjs"
  log "paperclip-runnerd done in $((SECONDS - start))s"
}

prepare() {
  ensure_fhs_loader
  ensure_install
  link_postgres_libstdcxx
  # @paperclipai/plugin-sdk (and shared under it) resolve to dist/, and the
  # server imports the SDK. This script fingerprints their sources and
  # rebuilds only when they changed (upstream's test:run:general runs it too).
  if [ "$plugin_deps_built" != true ]; then
    node scripts/ensure-plugin-build-deps.mjs
  fi
  if [ "${XLAB_DEV_RUNNERD:-0}" = 1 ]; then build_runnerd; fi
}

# Files changed on this branch: against the merge base with xlab, plus the
# working tree.
changed_files() {
  local base
  base=$(git merge-base HEAD origin/xlab 2>/dev/null || git merge-base HEAD xlab 2>/dev/null || true)
  {
    if [ -n "$base" ]; then git diff --name-only "$base"; fi
    git diff --name-only HEAD
    git ls-files --others --exclude-standard
  } | sort -u
}

# The workspace package directory that owns a path (or nothing).
package_of() {
  local dir=$1
  [ -d "$dir" ] || dir=$(dirname "$dir")
  while [ "$dir" != . ] && [ "$dir" != / ] && [ ! -f "$dir/package.json" ]; do dir=$(dirname "$dir"); done
  if [ "$dir" != . ] && [ "$dir" != / ]; then echo "$dir"; fi
}

resolve_base_ref() {
  local requested=${1:-}
  if [ -n "$requested" ]; then
    if git rev-parse --verify --quiet "${requested}^{commit}" >/dev/null 2>&1; then
      printf '%s\n' "$requested"; return 0
    fi
    echo "dev.sh pr-check: base ref '${requested}' not found" >&2; return 2
  fi
  if git rev-parse --verify --quiet 'origin/xlab^{commit}' >/dev/null 2>&1; then
    printf '%s\n' "origin/xlab"; return 0
  fi
  if git rev-parse --verify --quiet 'xlab^{commit}' >/dev/null 2>&1; then
    printf '%s\n' "xlab"; return 0
  fi
  echo "dev.sh pr-check: could not find default base ref (origin/xlab or xlab); pass --base <ref>" >&2
  return 2
}

cmd_pr_check() {
  local orig_args=("$@") requested_base=""
  while [ $# -gt 0 ]; do
    case $1 in
      --base)
        if [ $# -lt 2 ]; then echo "dev.sh pr-check: --base requires a ref argument" >&2; return 2; fi
        requested_base=$2; shift 2 ;;
      --base=*) requested_base=${1#--base=}; shift ;;
      -h | --help) echo "Usage: .xlab/dev.sh pr-check [--base <ref>]" >&2; return 0 ;;
      *) echo "dev.sh pr-check: unknown option '$1' (expected --base <ref>)" >&2; return 2 ;;
    esac
  done

  # Re-entering through `nix develop` execs a new bash and resets $SECONDS, so
  # "done in" used to leave out fork-guard and the .xlab unit tests (up to
  # 10 min). Carry the first start time across the exec.
  local start start_epoch
  start_epoch=${XLAB_PR_CHECK_START_EPOCH:-$(date +%s)}
  unset XLAB_PR_CHECK_START_EPOCH
  start=$(( SECONDS - ($(date +%s) - start_epoch) ))
  local base merge_base
  base=$(resolve_base_ref "$requested_base")
  merge_base=$(git merge-base "$base" HEAD 2>/dev/null || printf '%s\n' "$base")

  # Clear any prior passing stamp before running gates so a failure at any
  # stage can never leave a stale .xlab/.cache/pr-check.passed behind.
  rm -f "$pr_check_stamp_file"

  local dirty_status is_dirty=false dirty_flag=()
  dirty_status=$(git status --porcelain)
  if [ -n "$dirty_status" ]; then
    is_dirty=true
    dirty_flag=(--dirty)
    log "WARNING: working tree has uncommitted changes; fork_guard checks committed HEAD only"
  fi

  if [ "${XLAB_PR_CHECK_STATIC_DONE:-0}" != "1" ]; then
    log "pr-check [1/5]: fork-guard (${base}..HEAD)"
    if ! python3 -I "$root/.xlab/fork_guard.py" check "$base" HEAD; then
      rm -f "$pr_check_stamp_file"; log "pr-check FAILED at fork-guard"; return 1
    fi
    log "pr-check [2/5]: .xlab Python unit tests"
    if ! run_with_native_git env PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s .xlab -p 'test_*.py'; then
      rm -f "$pr_check_stamp_file"; log "pr-check FAILED at .xlab Python unit tests"; return 1
    fi
  fi
  unset XLAB_PR_CHECK_STATIC_DONE

  local plan_tmp
  plan_tmp=$(mktemp)
  if ! python3 -I "$dev_loop_py" plan "$merge_base" "${dirty_flag[@]}" >"$plan_tmp"; then
    rm -f "$plan_tmp" "$pr_check_stamp_file"; log "pr-check FAILED while planning scope"; return 1
  fi

  local scope_mode scope_reason needs_plugin_sdk_deps needs_runner_ts_deps needs_runner_rust
  local tests=()
  scope_mode=$(python3 -I "$dev_loop_py" plan-field "$plan_tmp" mode)
  scope_reason=$(python3 -I "$dev_loop_py" plan-field "$plan_tmp" reason)
  needs_plugin_sdk_deps=$(python3 -I "$dev_loop_py" plan-field "$plan_tmp" needs_plugin_sdk_deps)
  needs_runner_ts_deps=$(python3 -I "$dev_loop_py" plan-field "$plan_tmp" needs_runner_ts_deps)
  needs_runner_rust=$(python3 -I "$dev_loop_py" plan-field "$plan_tmp" needs_runner_rust)
  mapfile -t tests < <(python3 -I "$dev_loop_py" plan-field "$plan_tmp" tests)

  if [ "$scope_mode" = skip ]; then
    rm -f "$plan_tmp" "$failed_tests_file"
    log "pr-check fast-skip: ${scope_reason} (no install, typecheck, build or vitest needed)"
    python3 -I "$dev_loop_py" stamp-pass "$cache_dir" "${dirty_flag[@]}"
    log "pr-check done in $((SECONDS - start))s"
    return 0
  fi

  local need_rust=false
  if [ "$needs_runner_rust" = true ]; then need_rust=true; fi
  if ! has_toolchain "$need_rust"; then
    rm -f "$plan_tmp"
    export XLAB_PR_CHECK_STATIC_DONE=1 XLAB_PR_CHECK_START_EPOCH=$start_epoch
    if [ "$need_rust" = true ]; then export XLAB_DEV_NEED_RUST=1; fi
    if [ ${#orig_args[@]} -gt 0 ]; then enter_toolchain pr-check "${orig_args[@]}"; else enter_toolchain pr-check; fi
  fi
  unset XLAB_DEV_NEED_RUST

  if [ "$needs_runner_rust" = true ]; then XLAB_DEV_RUNNERD=1 prepare; else prepare; fi
  if [ "$scope_mode" = scoped ]; then
    if [ "$needs_plugin_sdk_deps" = true ]; then
      log "prep @paperclipai/plugin-sdk build deps"
      clean_env pnpm --filter @paperclipai/plugin-sdk ensure-build-deps
    fi
    if [ "$needs_runner_ts_deps" = true ] && [ "$needs_runner_rust" != true ]; then
      log "prep @paperclipai/paperclip-runner TypeScript dist"
      clean_env pnpm --filter @paperclipai/paperclip-runner run build:typescript
    fi
  fi

  local rc=0
  clean_env python3 -I "$dev_loop_py" run-typecheck "$plan_tmp" || rc=$?
  if [ "$rc" -ne 0 ]; then
    rm -f "$plan_tmp" "$pr_check_stamp_file"
    log "pr-check FAILED during scoped typecheck (exit ${rc}) after $((SECONDS - start))s"
    return "$rc"
  fi

  rc=0
  clean_env python3 -I "$dev_loop_py" run-builds "$plan_tmp" || rc=$?
  rm -f "$plan_tmp"
  if [ "$rc" -ne 0 ]; then
    rm -f "$pr_check_stamp_file"
    log "pr-check FAILED during planned build (exit ${rc}) after $((SECONDS - start))s"
    return "$rc"
  fi

  log "pr-check [5/5]: affected tests (${#tests[@]} file(s))"
  if [ ${#tests[@]} -eq 0 ]; then
    log "pr-check: no affected test files to run"
    rm -f "$failed_tests_file"
    python3 -I "$dev_loop_py" stamp-pass "$cache_dir" "${dirty_flag[@]}"
    log "pr-check done in $((SECONDS - start))s"
    return 0
  fi

  local run_failed_tmp test_status=0
  run_failed_tmp=$(mktemp)
  clean_env python3 -I "$dev_loop_py" run-tests "$vitest_json_file" "$run_failed_tmp" -- "${tests[@]}" || test_status=$?
  if [ "$test_status" -eq 0 ] && [ ! -s "$run_failed_tmp" ]; then
    rm -f "$run_failed_tmp" "$failed_tests_file"
    python3 -I "$dev_loop_py" stamp-pass "$cache_dir" "${dirty_flag[@]}"
    log "pr-check passed (0 failed test files) in $((SECONDS - start))s"
    return 0
  fi

  mkdir -p "$cache_dir"
  cp "$run_failed_tmp" "$failed_tests_file"
  rm -f "$run_failed_tmp" "$pr_check_stamp_file"
  local failed_list=() f
  mapfile -t failed_list < <(grep -v '^$' "$failed_tests_file" || true)
  log "pr-check FAILED (${#failed_list[@]} failed test file(s)) after $((SECONDS - start))s:"
  for f in "${failed_list[@]}"; do printf '  - %s\n' "$f" >&2; done
  log "Run: .xlab/dev.sh retry-failed"
  return 1
}

cmd_retry_failed() {
  local extra=()
  while [ $# -gt 0 ]; do
    case $1 in
      --) shift; extra=("$@"); break ;;
      -h | --help) echo "Usage: .xlab/dev.sh retry-failed [-- <vitest args>]" >&2; return 0 ;;
      *) extra=("$@"); break ;;
    esac
  done

  if [ ! -s "$failed_tests_file" ]; then
    log "No failed tests recorded in .xlab/.cache/failed-tests.txt. Run .xlab/dev.sh pr-check"
    return 0
  fi

  local orig_files=() existing_files=() f
  mapfile -t orig_files < <(grep -v '^$' "$failed_tests_file" | sort -u || true)
  for f in "${orig_files[@]}"; do
    if [ -f "$f" ]; then existing_files+=("$f"); else log "ignoring removed test file from failed-tests.txt: ${f}"; fi
  done
  if [ ${#existing_files[@]} -eq 0 ]; then
    rm -f "$failed_tests_file"
    log "All recorded failed test files no longer exist. Run .xlab/dev.sh pr-check"
    return 0
  fi

  if [ ${#extra[@]} -gt 0 ]; then enter_toolchain retry-failed -- "${extra[@]}"; else enter_toolchain retry-failed; fi
  prepare
  local start=$SECONDS run_failed_tmp status=0 extra_flags=() e
  for e in "${extra[@]}"; do extra_flags+=(--extra "$e"); done
  log "retry-failed: re-running ${#existing_files[@]} failed test file(s)"
  run_failed_tmp=$(mktemp)
  clean_env python3 -I "$dev_loop_py" run-tests "$vitest_json_file" "$run_failed_tmp" "${extra_flags[@]}" -- "${existing_files[@]}" || status=$?

  local still_failed=()
  mapfile -t still_failed < <(grep -v '^$' "$run_failed_tmp" | sort -u || true)
  rm -f "$run_failed_tmp"

  if [ "$status" -eq 0 ] && [ ${#still_failed[@]} -eq 0 ]; then
    rm -f "$failed_tests_file"
    log "All ${#existing_files[@]} previously failed test file(s) now pass in $((SECONDS - start))s!"
    log "Run one final .xlab/dev.sh pr-check before pushing."
    return 0
  fi

  mkdir -p "$cache_dir"
  if [ ${#still_failed[@]} -gt 0 ]; then
    printf '%s\n' "${still_failed[@]}" >"$failed_tests_file"
  else
    printf '%s\n' "${existing_files[@]}" >"$failed_tests_file"
    still_failed=("${existing_files[@]}")
  fi

  local passed_now=$(( ${#existing_files[@]} - ${#still_failed[@]} ))
  log "retry-failed: ${passed_now}/${#existing_files[@]} passed, ${#still_failed[@]} still failing after $((SECONDS - start))s:"
  for f in "${still_failed[@]}"; do printf '  - %s\n' "$f" >&2; done
  log "Run: .xlab/dev.sh retry-failed"
  return 1
}

cmd_install_hooks() {
  local hook_path backup
  hook_path=$(git rev-parse --git-path hooks/pre-push)
  mkdir -p "$(dirname "$hook_path")"

  if [ -e "$hook_path" ] || [ -L "$hook_path" ]; then
    local is_xlab_hook=false
    if [ -L "$hook_path" ] && [ "$(readlink -f "$hook_path" 2>/dev/null || true)" = "$(readlink -f "$root/.xlab/pre-push-hook.sh" 2>/dev/null || true)" ]; then
      is_xlab_hook=true
    elif [ -f "$hook_path" ] && grep -q 'xlab-pre-push-hook' "$hook_path" 2>/dev/null; then
      is_xlab_hook=true
    fi
    if [ "$is_xlab_hook" != true ]; then
      backup="${hook_path}.pre-xlab.bak"
      if [ -e "$backup" ] || [ -L "$backup" ]; then
        backup="${hook_path}.pre-xlab.$(date -u +%Y%m%dT%H%M%SZ).bak"
      fi
      mv "$hook_path" "$backup"
      log "Backed up existing pre-push hook to ${backup}"
    fi
  fi

  chmod +x "$root/.xlab/pre-push-hook.sh"
  cat >"$hook_path" <<'EOF'
#!/usr/bin/env bash
# xlab-pre-push-hook (installed by .xlab/dev.sh install-hooks)
set -euo pipefail
root=$(git rev-parse --show-toplevel)
exec "$root/.xlab/pre-push-hook.sh" "$@"
EOF
  chmod +x "$hook_path"
  log "Installed pre-push hook at ${hook_path} -> .xlab/pre-push-hook.sh"
}

cmd_test() {
  local files=() extra=()
  while [ $# -gt 0 ]; do
    case $1 in
      --) shift; extra=("$@"); break ;;
      # The first option and everything after it go to vitest (-t "name").
      -*) extra=("$@"); break ;;
      *) files+=("${1#./}") ;;
    esac
    shift
  done
  if [ ${#files[@]} -eq 0 ]; then
    mapfile -t files < <(changed_files | grep -E '\.test\.(ts|tsx|mts|js|mjs)$' || true)
    if [ ${#files[@]} -eq 0 ]; then
      echo "dev.sh test: name test files or directories (no changed test files found)" >&2
      exit 2
    fi
    log "testing changed files: ${files[*]}"
  fi
  prepare
  local root_files=() e2e=() e2e_node=() expanded=() f t status=0 root_pass_empty=false
  local e2e_dir=tests/runner-e2e
  for f in "${files[@]}"; do
    f=${f%/}
    if [ -d "$f" ] && [[ $f/ == "$e2e_dir"/* ]]; then
      t=$f
    elif [ -d "$f" ] && { [ "$f" = . ] || [[ $e2e_dir/ == "$f"/* ]]; }; then
      root_files+=("$f"); t=$e2e_dir; root_pass_empty=true
    else
      expanded+=("$f"); continue
    fi
    mapfile -t -O "${#expanded[@]}" expanded < <(git ls-files --cached --others --exclude-standard -- "$t" \
      | grep -E '\.(test|node-test)\.(ts|tsx|mts|js|mjs)$' | grep -v '/node_modules/' | sort -u)
  done
  for f in "${expanded[@]}"; do
    case $f in
      "$e2e_dir"/*)
        [ -f "$f" ] || continue
        if grep -qE "from ['\"]node:test['\"]" "$f"; then e2e_node+=("$f"); else e2e+=("$f"); fi ;;
      scripts/*)
        [ -f "$f" ] || continue
        if grep -qE "from ['\"]node:test['\"]" "$f"; then e2e_node+=("$f"); else root_files+=("$f"); fi ;;
      *) root_files+=("$f") ;;
    esac
  done
  local extra_root=()
  if $root_pass_empty; then extra_root=(--passWithNoTests); fi
  local start=$SECONDS
  if [ ${#root_files[@]} -gt 0 ]; then
    clean_env pnpm exec vitest run "${root_files[@]}" "${extra_root[@]}" "${extra[@]}" || status=$?
  fi
  if [ ${#e2e[@]} -gt 0 ]; then
    clean_env pnpm exec vitest run --config tests/runner-e2e/vitest.config.ts "${e2e[@]}" "${extra[@]}" || status=$?
  fi
  if [ ${#e2e_node[@]} -gt 0 ]; then
    clean_env node scripts/ci-profile/node-test.mjs "${e2e_node[@]}" || status=$?
  fi
  log "tests finished in $((SECONDS - start))s (exit ${status})"
  return "$status"
}

cmd_typecheck() {
  local targets=() pkgs=() t p
  targets=("$@")
  if [ ${#targets[@]} -eq 0 ]; then
    mapfile -t targets < <(changed_files)
  fi
  for t in "${targets[@]}"; do
    if [ -e "$t" ]; then p=$(package_of "$t"); else p=$t; fi
    [ -n "$p" ] && pkgs+=("$p")
  done
  mapfile -t pkgs < <(printf '%s\n' "${pkgs[@]}" | sort -u | grep -v '^$' || true)
  if [ ${#pkgs[@]} -eq 0 ]; then
    echo "dev.sh typecheck: no packages to check (name a package directory or @paperclipai/name)" >&2
    exit 2
  fi
  prepare
  local status=0 rust_changed=false
  if changed_files | grep -qE "^${runner_dir}/runner/"; then rust_changed=true; fi
  for p in "${pkgs[@]}"; do
    local filter=$p script=typecheck
    [ -d "$p" ] && filter="./$p"
    if [ "$p" = "$runner_dir" ] || [ "$p" = @paperclipai/paperclip-runner ]; then
      $rust_changed || script=typecheck:typescript
    fi
    log "typecheck ${p} (${script})"
    clean_env pnpm --filter "$filter" run "$script" || status=$?
  done
  return "$status"
}

sub=${1:-shell}
[ $# -gt 0 ] && shift
case $sub in
  pr-check) cmd_pr_check "$@" ;;
  retry-failed) cmd_retry_failed "$@" ;;
  install-hooks) cmd_install_hooks "$@" ;;
  test) enter_toolchain test "$@"; cmd_test "$@" ;;
  typecheck) enter_toolchain typecheck "$@"; cmd_typecheck "$@" ;;
  runnerd) enter_toolchain runnerd "$@"; ensure_fhs_loader; ensure_install; build_runnerd ;;
  install) enter_toolchain install "$@"; prepare ;;
  run) enter_toolchain run "$@"; prepare; clean_env "$@" ;;
  shell) enter_toolchain shell "$@"; prepare; exec bash --norc -i ;;
  -h | --help | help) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//' ;;
  *) echo "dev.sh: unknown command '${sub}' (test, typecheck, pr-check, retry-failed, install-hooks, runnerd, run, install, shell)" >&2; exit 2 ;;
esac

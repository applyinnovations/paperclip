#!/usr/bin/env bash
# One command for agents and humans to run Paperclip checks in the .xlab
# toolchain, with nothing to set up first:
#
#   .xlab/dev.sh test <file|dir>... [-- <vitest args>]   targeted vitest
#   .xlab/dev.sh typecheck [package-dir|name]...         typecheck (default:
#                                                        packages you changed)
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

# Enter the toolchain unless this process already has it. XLAB_GLIBC alone is
# not enough: an interactive `nix develop` shell keeps it even after
# something reset PATH.
if [ -z "${XLAB_GLIBC:-}" ] || ! command -v cargo >/dev/null 2>&1 || ! command -v lsof >/dev/null 2>&1; then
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
  exec nix develop "path:$root/.xlab" --command "$root/.xlab/dev.sh" "$@"
fi

if [ -n "${XLAB_DEV_OUTER_TMPDIR:-}" ]; then
  if [ "${TMPDIR:-}" != "$XLAB_DEV_OUTER_TMPDIR" ] && [ -d "${TMPDIR:-}" ]; then
    # Nothing has used the per-call directory yet; drop it while it is empty.
    rmdir "$TMPDIR" 2>/dev/null || true
  fi
  export TMPDIR=$XLAB_DEV_OUTER_TMPDIR TMP=$XLAB_DEV_OUTER_TMPDIR TEMP=$XLAB_DEV_OUTER_TMPDIR TEMPDIR=$XLAB_DEV_OUTER_TMPDIR
  unset XLAB_DEV_OUTER_TMPDIR
fi

log() { printf '::: %s\n' "$*" >&2; }

# Tests and checks run with a clean environment, as on upstream's runners.
# Agent sandboxes export provider variables set to empty strings
# (OPENAI_BASE_URL= fails @ai-sdk/openai at import, so whole server suites
# error before a test runs), PAPERCLIP_* run context the server reads, and
# credentials no test should see. Only the toolchain and cache variables pass.
clean_env() {
  local keep=(PATH HOME USER LANG LC_ALL TERM TMPDIR TZ CI NO_COLOR FORCE_COLOR
    XDG_CACHE_HOME XDG_CONFIG_HOME XDG_DATA_HOME COREPACK_HOME COREPACK_ENABLE_DOWNLOAD_PROMPT
    COREPACK_ENABLE_AUTO_PIN npm_config_store_dir npm_config_cache CARGO_HOME CARGO_TARGET_DIR
    NIX_LD NIX_LD_LIBRARY_PATH NIX_SSL_CERT_FILE SSL_CERT_FILE XLAB_GLIBC XLAB_LIBSTDCXX
    PAPERCLIP_VITEST_MAX_WORKERS PAPERCLIP_TEST_POSTGRES_TEMPLATE)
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
if [ ! -e /lib64/ld-linux-x86-64.so.2 ]; then
  if [ -w / ]; then
    mkdir -p /lib64 && ln -s "$XLAB_GLIBC/lib/ld-linux-x86-64.so.2" /lib64/ld-linux-x86-64.so.2
  else
    echo "dev.sh: /lib64/ld-linux-x86-64.so.2 is missing and / is read-only;" \
      "embedded Postgres cannot start. Use an agent-runtime image (it ships nix-ld)." >&2
    exit 1
  fi
fi

# Install when the lockfile or any manifest changed since the last install in
# this checkout (a no-op `pnpm install` still walks 1,300 packages). The
# fingerprint is over the files' current contents, tracked or new, staged or
# not, so an edit invalidates it before it is committed.
install_inputs() {
  local f
  git ls-files -z --cached --others --exclude-standard -- \
    pnpm-lock.yaml pnpm-workspace.yaml .npmrc package.json '**/package.json' 'patches/**' \
    | sort -zu \
    | while IFS= read -r -d '' f; do
        # A deleted tracked file is listed but has nothing to hash; its
        # absence still changes the fingerprint.
        if [ -f "$f" ]; then printf '%s %s\n' "$(sha256sum <"$f" | cut -d' ' -f1)" "$f"; fi
      done \
    | sha256sum | cut -d' ' -f1
}
stamp=node_modules/.xlab-dev-install
ensure_install() {
  local want
  want=$(install_inputs)
  if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$want" ]; then return; fi
  local start=$SECONDS
  log "pnpm install (lockfile or manifests changed)"
  pnpm install --frozen-lockfile --prefer-offline
  # Upstream's test:run checks the workspace symlinks before vitest.
  node cli/node_modules/tsx/dist/cli.mjs scripts/ensure-workspace-package-links.ts
  echo "$want" >"$stamp"
  log "pnpm install done in $((SECONDS - start))s"
}

# Embedded Postgres' bundled ICU wants the distribution's libstdc++, and its
# binaries look in their own lib directory first (ci.sh does the same).
link_postgres_libstdcxx() {
  local lib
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
  ensure_install
  link_postgres_libstdcxx
  # @paperclipai/plugin-sdk (and shared under it) resolve to dist/, and the
  # server imports the SDK. This script fingerprints their sources and
  # rebuilds only when they changed (upstream's test:run:general runs it too).
  node scripts/ensure-plugin-build-deps.mjs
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
  # Same split as ci.sh: tests/runner-e2e has its own vitest config (and
  # node:test files), everything else runs through the root projects, which
  # exclude it. A directory at or inside tests/runner-e2e is expanded into
  # its test files so each lands in the right runner; a directory above it
  # (tests, .) also goes to the root projects as given.
  local root_files=() e2e=() e2e_node=() expanded=() f t status=0 root_pass_empty=false
  local e2e_dir=tests/runner-e2e
  for f in "${files[@]}"; do
    f=${f%/}
    if [ -d "$f" ] && [[ $f/ == "$e2e_dir"/* ]]; then
      t=$f
    elif [ -d "$f" ] && { [ "$f" = . ] || [[ $e2e_dir/ == "$f"/* ]]; }; then
      # The root projects may have nothing under this directory.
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
    # paperclip-runner's typecheck also runs cargo fmt and cargo check on a
    # cold target directory; skip the Rust half unless Rust changed.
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
  test) cmd_test "$@" ;;
  typecheck) cmd_typecheck "$@" ;;
  runnerd) ensure_install; build_runnerd ;;
  install) prepare ;;
  run) prepare; clean_env "$@" ;;
  shell) prepare; exec bash --norc -i ;;
  -h | --help | help) sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//' ;;
  *) echo "dev.sh: unknown command '${sub}' (test, typecheck, runnerd, run, install, shell)" >&2; exit 2 ;;
esac

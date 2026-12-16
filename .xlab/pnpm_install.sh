# shellcheck shell=bash
# Dependency install shared by .xlab/dev.sh (agent sandboxes) and .xlab/ci.sh
# (Tekton pods), so both take the same path (APP-3405, APP-3537). Source it
# from the repository root, then:
#
#   xlab_pnpm_restore [store-dir]
#       Restore the published pnpmDeps archive from niks3 into store-dir
#       (default: $npm_config_store_dir or pnpm's default) through
#       .xlab/pnpm_cache.sh. Never fails: on any miss or error it logs one
#       line and leaves the plain install to fetch. Sets
#       XLAB_PNPM_RESTORE_STATUS to exact, partial, warm, fallback or "".
#       XLAB_PNPM_CACHE=0 turns the restore off.
#
#   xlab_pnpm_install [--plugin-build-deps]
#       Install. After an exact restore (the store holds every package the
#       lockfile names): `pnpm install --offline --ignore-scripts` and run the
#       lifecycle scripts in parallel with .xlab/postinstall_fast.mjs.
#       Otherwise: `pnpm install --frozen-lockfile --prefer-offline` and
#       repair workspace links. --plugin-build-deps also builds the plugin SDK
#       dist/ in parallel on the fast path and sets
#       XLAB_PNPM_PLUGIN_DEPS_BUILT=true. XLAB_FAST_INSTALL=0 turns the fast
#       path off.

XLAB_PNPM_RESTORE_STATUS=""
XLAB_PNPM_PLUGIN_DEPS_BUILT=false

_xlab_pnpm_log() { printf '::: %s\n' "$*" >&2; }

xlab_pnpm_restore() {
  local store_dir=${1:-${npm_config_store_dir:-}}
  XLAB_PNPM_RESTORE_STATUS=""
  if [ "${XLAB_PNPM_CACHE:-1}" = "0" ] || [ ! -x .xlab/pnpm_cache.sh ]; then
    return 0
  fi
  local status_file
  status_file=$(mktemp "${TMPDIR:-/tmp}/xlab-pnpm-status.XXXXXX" 2>/dev/null || true)
  XLAB_PNPM_RESTORE_STATUS_FILE="$status_file" \
    .xlab/pnpm_cache.sh restore --fallback-ok ${store_dir:+"$store_dir"} ||
    _xlab_pnpm_log "pnpm-cache: restore failed; continuing with plain pnpm install"
  if [ -n "$status_file" ]; then
    if [ -f "$status_file" ]; then
      XLAB_PNPM_RESTORE_STATUS=$(cat "$status_file" 2>/dev/null || true)
    fi
    rm -f "$status_file" 2>/dev/null || true
  fi
  return 0
}

xlab_pnpm_install() {
  local plugin_build_deps=false
  while [ $# -gt 0 ]; do
    case $1 in
      --plugin-build-deps) plugin_build_deps=true ;;
      *) echo "xlab_pnpm_install: unknown flag '$1'" >&2; return 2 ;;
    esac
    shift
  done
  XLAB_PNPM_PLUGIN_DEPS_BUILT=false
  if [ "$XLAB_PNPM_RESTORE_STATUS" = exact ] && [ "${XLAB_FAST_INSTALL:-1}" != "0" ] && [ -f .xlab/postinstall_fast.mjs ]; then
    _xlab_pnpm_log "pnpm install (exact niks3 store restored; offline fast-path)"
    pnpm install --frozen-lockfile --offline --no-verify-store-integrity --ignore-scripts || return $?
    # Dependency and workspace postinstalls plus workspace link repair, in
    # parallel with building @paperclipai/shared + plugin-sdk dist/.
    node .xlab/postinstall_fast.mjs &
    local post_pid=$! plugin_pid="" post_rc=0 plugin_rc=0
    if $plugin_build_deps && [ -f scripts/ensure-plugin-build-deps.mjs ]; then
      node scripts/ensure-plugin-build-deps.mjs &
      plugin_pid=$!
    fi
    wait "$post_pid" || post_rc=$?
    if [ -n "$plugin_pid" ]; then
      wait "$plugin_pid" || plugin_rc=$?
    fi
    if [ "$post_rc" -ne 0 ]; then return "$post_rc"; fi
    if [ "$plugin_rc" -ne 0 ]; then return "$plugin_rc"; fi
    if [ -n "$plugin_pid" ]; then XLAB_PNPM_PLUGIN_DEPS_BUILT=true; fi
  else
    _xlab_pnpm_log "pnpm install (frozen lockfile, prefer offline)"
    pnpm install --frozen-lockfile --prefer-offline || return $?
    # Upstream's test:run checks the workspace symlinks before vitest.
    if [ -f .xlab/postinstall_fast.mjs ]; then
      node .xlab/postinstall_fast.mjs --links-only || return $?
    fi
  fi
}

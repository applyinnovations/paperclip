#!/usr/bin/env bash
# Manage the pre-built compressed pnpm store (pnpmDeps) published to niks3
# from Tekton (APP-3404) and restored in fresh agent sandboxes / CI pods
# (APP-3405).
#
# Subcommands:
#   .xlab/pnpm_cache.sh key [--lockfile-only]
#       Print a deterministic ci-cache-v1-safe cache key for the pnpm inputs.
#   .xlab/pnpm_cache.sh manifests-sha256
#       Print the SHA-256 fingerprint over pnpm-lock.yaml, pnpm-workspace.yaml,
#       .npmrc, patches/**, and all workspace package.json files.
#   .xlab/pnpm_cache.sh lockfile-sha256
#       Print the SHA-256 of pnpm-lock.yaml.
#   .xlab/pnpm_cache.sh out-path
#       Print the Nix store path for packages.x86_64-linux.pnpmDeps (eval only;
#       never builds or copies the parent repo).
#   .xlab/pnpm_cache.sh check-fresh
#       Exit 0 if .xlab/pnpm-deps.json matches the current manifests and has a
#       real outputHash; exit 1 if stale.
#   .xlab/pnpm_cache.sh check-pin [--probe]
#       PR gate (.xlab/ci.sh, .xlab/dev.sh pr-check): exit 1 with refresh
#       instructions when .xlab/pnpm-deps.json does not match the manifests.
#       --probe (Tekton) also probes the outputHash and prints the JSON to commit.
#   .xlab/pnpm_cache.sh status
#       Print JSON status (key, hashes, freshness, outPath).
#   .xlab/pnpm_cache.sh stage-src <dest-dir>
#       Copy only the pnpm manifest inputs into <dest-dir> for Nix builds.
#   .xlab/pnpm_cache.sh restore [--fallback-ok] [store-dir]
#       Substitute the compressed pnpmDeps archive from niks3 (NEVER builds:
#       max-jobs=0, fallback=false) and stream-extract into store-dir (default:
#       $npm_config_store_dir or $XDG_DATA_HOME/pnpm/store). Skips if store-dir
#       is already populated. Falls back cleanly on any error with one log line.
#   .xlab/pnpm_cache.sh prefetch <status-file> [store-dir]
#       Substitute the compressed pnpmDeps archive into /nix/store without
#       extracting (used by .xlab/dev.sh to overlap pnpmDeps download with
#       `nix develop` on cold sandboxes). Never builds (max-jobs=0, fallback=false).
#   .xlab/pnpm_cache.sh build-ci [--strict]
#       Build pnpmDeps in Tekton (devshell-cache.yaml) using staged manifests.
#       When the pin is stale, probes and logs the refreshed pnpm-deps.json
#       without breaking devshell publishing (unless --strict is passed).
#   .xlab/pnpm_cache.sh compute-hash [--write] [--force]
#       Probe the exact SRI outputHash for the current manifests. Refuses to run
#       in small sandboxes (<12 GiB free on /nix or <8 GiB on TMPDIR) unless
#       --force is passed (APP-3217 eviction guard).
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=${XLAB_PNPM_CACHE_ROOT:-$(cd "$script_dir/.." && pwd)}
meta_file=${XLAB_PNPM_DEPS_META:-"$root/.xlab/pnpm-deps.json"}
fake_hash="sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="

log() {
  printf '::: pnpm-cache: %s\n' "$*" >&2
}

json_field() {
  local field=$1
  python3 - "$meta_file" "$field" <<'PY'
import json, sys
path, field = sys.argv[1], sys.argv[2]
try:
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
except FileNotFoundError:
    sys.exit(0)
val = data.get(field, "")
if isinstance(val, str):
    sys.stdout.write(val)
PY
}

list_manifest_files() {
  cd "$root"
  if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git ls-files -z --cached --others --exclude-standard -- \
      pnpm-lock.yaml pnpm-workspace.yaml .npmrc package.json '**/package.json' 'patches/**' \
      | LC_ALL=C sort -zu
  else
    python3 - "$root" <<'PY'
import os, sys
root = sys.argv[1]
files = []
for name in ("pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", "package.json"):
    if os.path.isfile(os.path.join(root, name)):
        files.append(name)
for dirpath, dirnames, filenames in os.walk(root):
    dirnames[:] = [d for d in dirnames if d not in (".git", "node_modules", ".xlab", ".tekton")]
    rel_dir = os.path.relpath(dirpath, root)
    if rel_dir == ".":
        continue
    if "package.json" in filenames:
        files.append(os.path.join(rel_dir, "package.json"))
patches_dir = os.path.join(root, "patches")
if os.path.isdir(patches_dir):
    for dirpath, _, filenames in os.walk(patches_dir):
        for fn in filenames:
            rel = os.path.relpath(os.path.join(dirpath, fn), root)
            files.append(rel)
for rel in sorted(set(files)):
    sys.stdout.buffer.write(rel.encode("utf-8") + b"\0")
PY
  fi
}

cmd_lockfile_sha256() {
  if [ ! -f "$root/pnpm-lock.yaml" ]; then
    echo "pnpm_cache.sh: missing $root/pnpm-lock.yaml" >&2
    exit 1
  fi
  sha256sum <"$root/pnpm-lock.yaml" | cut -d' ' -f1
}

cmd_manifests_sha256() {
  local f
  cd "$root"
  list_manifest_files \
    | while IFS= read -r -d '' f; do
        if [ -f "$f" ]; then
          printf '%s %s\n' "$(sha256sum <"$f" | cut -d' ' -f1)" "$f"
        fi
      done \
    | sha256sum | cut -d' ' -f1
}

cmd_key() {
  local lockfile_only=false
  while [ $# -gt 0 ]; do
    case $1 in
      --lockfile-only) lockfile_only=true ;;
      *) echo "pnpm_cache.sh key: unknown flag '$1'" >&2; exit 2 ;;
    esac
    shift
  done
  if $lockfile_only; then
    local h
    h=$(cmd_lockfile_sha256)
    printf 'pnpm-lock-v3-%s\n' "${h:0:32}"
  else
    local h
    h=$(cmd_manifests_sha256)
    printf 'pnpm-v3-%s\n' "${h:0:32}"
  fi
}

cmd_stage_src() {
  if [ $# -ne 1 ] || [ -z "$1" ]; then
    echo "usage: pnpm_cache.sh stage-src <dest-dir>" >&2
    exit 2
  fi
  local dest=$1 f
  mkdir -p "$dest"
  cd "$root"
  while IFS= read -r -d '' f; do
    if [ -f "$f" ]; then
      mkdir -p "$dest/$(dirname "$f")"
      cp -p "$f" "$dest/$f"
    fi
  done < <(list_manifest_files)
}

cmd_out_path() {
  if ! command -v nix >/dev/null 2>&1; then
    echo "pnpm_cache.sh out-path: nix is not on PATH" >&2
    exit 127
  fi
  nix eval --raw "path:$root/.xlab#packages.x86_64-linux.pnpmDeps.outPath"
  printf '\n'
}

is_real_hash() {
  local h=$1
  [ -n "$h" ] && [ "$h" != "$fake_hash" ]
}

cmd_check_fresh() {
  if [ ! -f "$meta_file" ]; then
    log "stale: missing $meta_file"
    return 1
  fi
  local actual_manifests pinned_manifests pinned_hash
  actual_manifests=$(cmd_manifests_sha256)
  pinned_manifests=$(json_field manifestsSha256)
  pinned_hash=$(json_field outputHash)
  if ! is_real_hash "$pinned_hash"; then
    log "stale: outputHash in $meta_file is unset or placeholder"
    return 1
  fi
  if [ "$actual_manifests" != "$pinned_manifests" ]; then
    log "stale: manifestsSha256 mismatch (pinned=${pinned_manifests:-none}, current=$actual_manifests)"
    return 1
  fi
  log "fresh: manifestsSha256=$actual_manifests outputHash=$pinned_hash"
  return 0
}

cmd_status() {
  local lock_sha manifests_sha pinned_lock pinned_manifests pinned_hash fresh=false out_path="" key
  lock_sha=$(cmd_lockfile_sha256)
  manifests_sha=$(cmd_manifests_sha256)
  key="pnpm-v3-${manifests_sha:0:32}"
  pinned_lock=$(json_field lockfileSha256)
  pinned_manifests=$(json_field manifestsSha256)
  pinned_hash=$(json_field outputHash)
  if is_real_hash "$pinned_hash" && [ "$manifests_sha" = "$pinned_manifests" ]; then
    fresh=true
  fi
  if command -v nix >/dev/null 2>&1 && [ -f "$root/.xlab/flake.nix" ]; then
    out_path=$(nix eval --raw "path:$root/.xlab#packages.x86_64-linux.pnpmDeps.outPath" 2>/dev/null || true)
  fi
  python3 - "$key" "$lock_sha" "$manifests_sha" "$pinned_lock" "$pinned_manifests" "$pinned_hash" "$fresh" "$out_path" <<'PY'
import json, sys
key, lock_sha, manifests_sha, pinned_lock, pinned_manifests, pinned_hash, fresh, out_path = sys.argv[1:]
print(json.dumps({
    "key": key,
    "lockfileSha256": lock_sha,
    "manifestsSha256": manifests_sha,
    "pinnedLockfileSha256": pinned_lock,
    "pinnedManifestsSha256": pinned_manifests,
    "outputHash": pinned_hash,
    "fresh": fresh == "true",
    "outPath": out_path,
}, indent=2))
PY
}

default_store_dir() {
  if [ -n "${npm_config_store_dir:-}" ]; then
    printf '%s' "$npm_config_store_dir"
    return
  fi
  printf '%s' "${XDG_DATA_HOME:-$HOME/.local/share}/pnpm/store"
}

store_is_warm() {
  local dir=$1
  [ -d "$dir/v3/files" ] && [ -n "$(find "$dir/v3/files" -mindepth 1 -maxdepth 2 -print -quit 2>/dev/null)" ]
}

write_restore_status() {
  if [ -n "${XLAB_PNPM_RESTORE_STATUS_FILE:-}" ]; then
    printf '%s\n' "$1" >"$XLAB_PNPM_RESTORE_STATUS_FILE" 2>/dev/null || true
  fi
}

extract_archive() {
  local archive=$1 dest=$2
  local existed=false
  [ -d "$dest" ] && existed=true
  mkdir -p "$dest" || return $?
  local extract_ok=false
  if command -v zstd >/dev/null 2>&1; then
    if zstd -d -T0 -q --stdout "$archive" | tar -xf - -C "$dest"; then
      extract_ok=true
    fi
  elif tar --zstd -xf "$archive" -C "$dest"; then
    extract_ok=true
  fi
  if ! $extract_ok; then
    chmod -R u+w "$dest" 2>/dev/null || true
    if $existed; then
      find "$dest" -mindepth 1 -delete 2>/dev/null || true
    else
      rm -rf "$dest" 2>/dev/null || true
    fi
    return 1
  fi
  chmod -R u+w "$dest" || return $?
}

realise_pnpm_deps() {
  local store_path=$1
  if [ -f "$store_path/pnpm-store.tar.zst" ]; then
    return 0
  fi
  # Substitute ONLY: max-jobs=0 and fallback=false guarantee a sandbox
  # never builds pnpmDeps locally (APP-3217/APP-3404).
  local realise_args=(--realise "$store_path" --option max-jobs 0 --option fallback false --option connect-timeout 5)
  if [ -n "${XLAB_PNPM_CACHE_SUBSTITUTERS:-}" ]; then
    realise_args+=(--option substituters "$XLAB_PNPM_CACHE_SUBSTITUTERS")
  fi
  nix-store "${realise_args[@]}" >/dev/null 2>&1 && [ -f "$store_path/pnpm-store.tar.zst" ]
}

# Compute the Nix Fixed-Output Derivation store path for recursive sha256
# paperclip-pnpm-deps directly from outputHash without invoking `nix eval`
# (avoids racing `nix develop` for the nixpkgs flake input during prefetch).
fod_out_path() {
  local sri=$1
  python3 - "$sri" <<'PY'
import base64, hashlib, sys

sri = sys.argv[1]
if not sri.startswith("sha256-"):
    sys.exit(1)
try:
    raw = base64.b64decode(sri.split("-", 1)[1], validate=True)
except Exception:
    sys.exit(1)
if len(raw) != 32:
    sys.exit(1)

nix_b32 = "0123456789abcdfghijklmnpqrsvwxyz"
fp = f"source:sha256:{raw.hex()}:/nix/store:paperclip-pnpm-deps"
digest = hashlib.sha256(fp.encode("utf-8")).digest()
h = bytearray(20)
for i, b in enumerate(digest):
    h[i % 20] ^= b
out = []
for n in range(31, -1, -1):
    bit = n * 5
    i = bit // 8
    j = bit % 8
    c = (h[i] >> j) & 0x1F
    if i + 1 < 20 and j > 3:
        c |= (h[i + 1] << (8 - j)) & 0x1F
    out.append(nix_b32[c & 0x1F])
sys.stdout.write(f"/nix/store/{''.join(out)}-paperclip-pnpm-deps")
PY
}

cmd_prefetch() {
  local status_file=${1:-}
  local store_dir=${2:-}
  if [ -z "$store_dir" ]; then
    store_dir=$(default_store_dir)
  fi
  if store_is_warm "$store_dir"; then
    [ -n "$status_file" ] && printf 'warm\n' >"$status_file" 2>/dev/null || true
    return 0
  fi
  local pinned_hash store_path=""
  pinned_hash=$(json_field outputHash)
  if ! is_real_hash "$pinned_hash" || ! command -v nix-store >/dev/null 2>&1; then
    [ -n "$status_file" ] && printf 'miss\n' >"$status_file" 2>/dev/null || true
    return 0
  fi
  if store_path=$(fod_out_path "$pinned_hash" 2>/dev/null) && [ -n "$store_path" ]; then
    if realise_pnpm_deps "$store_path"; then
      [ -n "$status_file" ] && printf 'ok\t%s\n' "$store_path" >"$status_file" 2>/dev/null || true
      return 0
    fi
  fi
  [ -n "$status_file" ] && printf 'miss\n' >"$status_file" 2>/dev/null || true
  return 0
}

cmd_restore() {
  local fallback_ok=false store_dir=""
  while [ $# -gt 0 ]; do
    case $1 in
      --fallback-ok) fallback_ok=true ;;
      -*) echo "pnpm_cache.sh restore: unknown flag '$1'" >&2; exit 2 ;;
      *)
        if [ -n "$store_dir" ]; then
          echo "pnpm_cache.sh restore: unexpected extra argument '$1'" >&2
          exit 2
        fi
        store_dir=$1
        ;;
    esac
    shift
  done

  if [ -z "$store_dir" ]; then
    store_dir=$(default_store_dir)
  fi

  local prefetch_state="" prefetch_path=""
  if [ -n "${XLAB_PNPM_PREFETCH_LOCK:-}" ] && [ -f "$XLAB_PNPM_PREFETCH_LOCK" ]; then
    if command -v flock >/dev/null 2>&1; then
      flock -s "$XLAB_PNPM_PREFETCH_LOCK" true 2>/dev/null || true
    fi
    IFS=$'\t' read -r prefetch_state prefetch_path <"$XLAB_PNPM_PREFETCH_LOCK" || true
    rm -f "$XLAB_PNPM_PREFETCH_LOCK" 2>/dev/null || true
  fi

  if store_is_warm "$store_dir"; then
    log "store already warm at $store_dir; skipping restore"
    write_restore_status warm
    return 0
  fi

  local start=$SECONDS archive="" source_desc="" pinned_hash="" pinned_manifests="" actual_manifests=""
  pinned_hash=$(json_field outputHash)
  pinned_manifests=$(json_field manifestsSha256)
  actual_manifests=$(cmd_manifests_sha256)

  local expected_fod=""
  if is_real_hash "$pinned_hash"; then
    expected_fod=$(fod_out_path "$pinned_hash" 2>/dev/null || true)
  fi

  # Fast path: parallel HTTP Range streaming directly from niks3 with full
  # NAR SHA-256 verification against the pinned FOD outputHash (APP-3405).
  # Overlaps download + extraction (~9-14s vs ~50-75s single-stream) and saves
  # 874 MiB of /nix disk. Falls through cleanly to nix-store --realise on any
  # miss, non-HTTP substituter, or test stub.
  if [ "${XLAB_PNPM_STREAM_RESTORE:-1}" != "0" ] \
    && [ -n "$expected_fod" ] \
    && [ ! -f "$expected_fod/pnpm-store.tar.zst" ] \
    && [ -f "$script_dir/pnpm_cache_stream.py" ] \
    && command -v python3 >/dev/null 2>&1 \
    && command -v zstd >/dev/null 2>&1; then
    local stream_subs=""
    if [ -n "${XLAB_PNPM_CACHE_SUBSTITUTERS:-}" ]; then
      stream_subs=$XLAB_PNPM_CACHE_SUBSTITUTERS
    elif command -v nix >/dev/null 2>&1; then
      local s1="" s2=""
      s1=$(nix config show substituters 2>/dev/null || true)
      s2=$(nix config show extra-substituters 2>/dev/null || true)
      stream_subs="${s1} ${s2}"
    fi
    if [[ "$stream_subs" == *http://* ]] || [[ "$stream_subs" == *https://* ]]; then
      local stream_src=""
      if stream_src=$(python3 -I "$script_dir/pnpm_cache_stream.py" \
        --store-path "$expected_fod" \
        --output-hash "$pinned_hash" \
        --dest "$store_dir" \
        --substituters "$stream_subs") && [ -n "$stream_src" ]; then
        local elapsed=$((SECONDS - start))
        if [ "$actual_manifests" = "$pinned_manifests" ]; then
          log "restored exact store via parallel stream from $stream_src into $store_dir in ${elapsed}s (offline-ready)"
          write_restore_status exact
        else
          log "restored partial store via parallel stream from $stream_src into $store_dir in ${elapsed}s (stale hash: manifests changed since pin; pnpm will fetch delta)"
          write_restore_status partial
        fi
        return 0
      fi
    fi
  fi

  if [ "$prefetch_state" = "ok" ] && [ -n "$prefetch_path" ] && [ "$prefetch_path" = "$expected_fod" ] && [ -f "$prefetch_path/pnpm-store.tar.zst" ]; then
    archive="$prefetch_path/pnpm-store.tar.zst"
    source_desc="$prefetch_path"
  elif [ "$prefetch_state" != "miss" ] && is_real_hash "$pinned_hash" && command -v nix >/dev/null 2>&1 && command -v nix-store >/dev/null 2>&1; then
    local store_path=""
    if store_path=$(nix eval --raw "path:$root/.xlab#packages.x86_64-linux.pnpmDeps.outPath" 2>/dev/null) && [ -n "$store_path" ]; then
      if realise_pnpm_deps "$store_path"; then
        archive="$store_path/pnpm-store.tar.zst"
        source_desc="$store_path"
      fi
    fi
  fi

  # Optional fallback: pre-fetched archive from Garage ci-cache-v1.
  if [ -z "$archive" ] && [ -n "${XLAB_PNPM_ARCHIVE_PATH:-}" ] && [ -f "$XLAB_PNPM_ARCHIVE_PATH" ]; then
    archive="$XLAB_PNPM_ARCHIVE_PATH"
    source_desc="ci-cache:$XLAB_PNPM_ARCHIVE_PATH"
  fi

  if [ -z "$archive" ]; then
    local reason="niks3 substitute miss or unreachable"
    if ! is_real_hash "$pinned_hash"; then
      reason="pnpmDeps outputHash is unpinned in .xlab/pnpm-deps.json"
    elif ! command -v nix >/dev/null 2>&1 || ! command -v nix-store >/dev/null 2>&1; then
      reason="nix/nix-store not on PATH"
    fi
    log "falling back to plain install ($reason)"
    write_restore_status fallback
    $fallback_ok && return 0 || return 1
  fi

  if ! extract_archive "$archive" "$store_dir"; then
    log "falling back to plain install (failed to extract $archive)"
    write_restore_status fallback
    $fallback_ok && return 0 || return 1
  fi

  local elapsed=$((SECONDS - start))
  if [ "$actual_manifests" = "$pinned_manifests" ]; then
    log "restored exact store from $source_desc into $store_dir in ${elapsed}s (offline-ready)"
    write_restore_status exact
  else
    log "restored partial store from $source_desc into $store_dir in ${elapsed}s (stale hash: manifests changed since pin; pnpm will fetch delta)"
    write_restore_status partial
  fi
  return 0
}

check_disk_guard() {
  local force=$1
  if $force; then
    return 0
  fi
  if [ "${XLAB_SANDBOX_NO_PNPM_BUILD:-0}" = "1" ]; then
    echo "pnpm_cache.sh: refusing to build pnpmDeps in an agent sandbox (XLAB_SANDBOX_NO_PNPM_BUILD=1; APP-3217/APP-3404). Run in Tekton or pass --force." >&2
    exit 1
  fi
  local nix_dir=${XLAB_PNPM_NIX_DIR:-/nix}
  local tmp_dir=${TMPDIR:-/tmp}
  local nix_avail_kb tmp_avail_kb min_nix_kb min_tmp_kb
  min_nix_kb=${XLAB_PNPM_MIN_NIX_KB:-12582912}   # 12 GiB
  min_tmp_kb=${XLAB_PNPM_MIN_TMP_KB:-8388608}    # 8 GiB
  if [ -d "$nix_dir" ]; then
    nix_avail_kb=$(df -Pk "$nix_dir" | awk 'NR==2 {print $4}')
    if [ "${nix_avail_kb:-0}" -lt "$min_nix_kb" ]; then
      echo "pnpm_cache.sh: refusing to build pnpmDeps with only $((nix_avail_kb / 1024)) MiB free on $nix_dir (need >= $((min_nix_kb / 1024)) MiB; APP-3217 eviction guard). Build in Tekton or pass --force." >&2
      exit 1
    fi
  fi
  if [ -d "$tmp_dir" ]; then
    tmp_avail_kb=$(df -Pk "$tmp_dir" | awk 'NR==2 {print $4}')
    if [ "${tmp_avail_kb:-0}" -lt "$min_tmp_kb" ]; then
      echo "pnpm_cache.sh: refusing to build pnpmDeps with only $((tmp_avail_kb / 1024)) MiB free on $tmp_dir (need >= $((min_tmp_kb / 1024)) MiB; APP-3217 eviction guard). Build in Tekton or pass --force." >&2
      exit 1
    fi
  fi
}

probe_hash_from_stage() {
  local stage_dir=$1 log_file=$2
  nix build --no-link --no-write-lock-file --print-build-logs \
    --override-input pnpmSrc "path:$stage_dir" \
    "path:$root/.xlab#packages.x86_64-linux.pnpmDepsProbe" >"$log_file" 2>&1 || true
  python3 - "$log_file" <<'PY'
import re, sys
text = open(sys.argv[1], encoding="utf-8", errors="replace").read()
m = re.search(r"got:\s+(sha256-[A-Za-z0-9+/=]+)", text)
if not m:
    sys.exit(1)
print(m.group(1))
PY
}

render_meta_json() {
  local lock_sha=$1 manifests_sha=$2 output_hash=$3
  python3 - "$lock_sha" "$manifests_sha" "$output_hash" <<'PY'
import json, sys
lock_sha, manifests_sha, output_hash = sys.argv[1:]
print(json.dumps({
    "lockfileSha256": lock_sha,
    "manifestsSha256": manifests_sha,
    "outputHash": output_hash,
    "pnpmVersion": "9.15.9",
    "storeVersion": "v3",
    "system": "x86_64-linux",
}, indent=2))
PY
}

report_archive_metrics() {
  local store_path=$1 elapsed=$2
  local archive="$store_path/pnpm-store.tar.zst"
  if [ ! -f "$archive" ]; then
    log "warning: $archive not found"
    return 0
  fi
  local archive_bytes unpacked_bytes
  archive_bytes=$(stat -c%s "$archive")
  unpacked_bytes=$(tar --zstd -tvf "$archive" | awk '{sum += $3} END {printf "%.0f", sum}')
  log "built $store_path in ${elapsed}s (archive=$((archive_bytes / 1048576)) MiB / ${archive_bytes} B, unpacked=$((unpacked_bytes / 1048576)) MiB / ${unpacked_bytes} B)"
}

cmd_compute_hash() {
  local write_file=false force=false
  while [ $# -gt 0 ]; do
    case $1 in
      --write) write_file=true ;;
      --force) force=true ;;
      *) echo "pnpm_cache.sh compute-hash: unknown flag '$1'" >&2; exit 2 ;;
    esac
    shift
  done

  check_disk_guard "$force"

  local stage_dir log_file
  stage_dir=$(mktemp -d)
  log_file=$(mktemp)
  trap 'rm -rf "${stage_dir:-}" "${log_file:-}"' EXIT

  cmd_stage_src "$stage_dir"
  local lock_sha manifests_sha new_hash
  lock_sha=$(cmd_lockfile_sha256)
  manifests_sha=$(cmd_manifests_sha256)

  log "probing pnpmDeps outputHash (manifestsSha256=$manifests_sha)..."
  if ! new_hash=$(probe_hash_from_stage "$stage_dir" "$log_file"); then
    echo "pnpm_cache.sh compute-hash: failed to extract SRI hash from nix build log:" >&2
    tail -n 40 "$log_file" >&2
    exit 1
  fi

  local rendered
  rendered=$(render_meta_json "$lock_sha" "$manifests_sha" "$new_hash")
  if $write_file; then
    printf '%s\n' "$rendered" >"$meta_file"
    log "updated $meta_file with outputHash=$new_hash"
  else
    printf '%s\n' "$rendered"
  fi
}

# The pull request gate for the pin (APP-6685). devshell-cache publishes
# pnpmDeps only for the outputHash pinned in .xlab/pnpm-deps.json, and only when
# that pin matches the manifests it builds, so a stale pin silently turns every
# restore into a ~7 GB registry install. A change to pnpm-lock.yaml,
# pnpm-workspace.yaml, .npmrc, any package.json or patches/ must carry the
# refreshed pin. With --probe (Tekton, which has the disk), a stale pin also
# probes the exact outputHash and prints the file to commit.
cmd_check_pin() {
  local probe=false
  while [ $# -gt 0 ]; do
    case $1 in
      --probe) probe=true ;;
      *) echo "pnpm_cache.sh check-pin: unknown flag '$1'" >&2; exit 2 ;;
    esac
    shift
  done

  local lock_sha manifests_sha pinned_manifests pinned_hash
  manifests_sha=$(cmd_manifests_sha256)
  pinned_manifests=$(json_field manifestsSha256)
  pinned_hash=$(json_field outputHash)
  if is_real_hash "$pinned_hash" && [ "$manifests_sha" = "$pinned_manifests" ]; then
    log "pin is current: manifestsSha256=$manifests_sha outputHash=$pinned_hash"
    return 0
  fi
  # No "error" wording below: the CI failure digest then shows these lines and
  # the JSON verbatim instead of picking out hint-matching lines.
  log "STALE PIN: .xlab/pnpm-deps.json does not match this tree's pnpm manifests (pinned=${pinned_manifests:-none}, current=$manifests_sha)."
  log "Without a current pin, devshell-cache publishes no pnpm store and every CI run and sandbox reinstalls from the registry."
  if ! $probe; then
    log "Refresh it with: .xlab/pnpm_cache.sh compute-hash --write (needs >= 12 GiB free on /nix), or copy the JSON the test-affected check prints."
    return 1
  fi
  local stage_dir log_file new_hash
  stage_dir=$(mktemp -d)
  log_file=$(mktemp)
  trap 'rm -rf "${stage_dir:-}" "${log_file:-}"' EXIT
  cmd_stage_src "$stage_dir"
  lock_sha=$(cmd_lockfile_sha256)
  log "probing the refreshed outputHash (a few minutes)..."
  if ! new_hash=$(probe_hash_from_stage "$stage_dir" "$log_file"); then
    log "The outputHash probe did not produce a hash; run .xlab/pnpm_cache.sh compute-hash --write where /nix has >= 12 GiB free. Probe log tail:"
    tail -n 25 "$log_file" >&2
    return 1
  fi
  log "Commit this as .xlab/pnpm-deps.json (or run .xlab/pnpm_cache.sh compute-hash --write):"
  render_meta_json "$lock_sha" "$manifests_sha" "$new_hash"
  return 1
}

cmd_build_ci() {
  local strict=false
  while [ $# -gt 0 ]; do
    case $1 in
      --strict) strict=true ;;
      *) echo "pnpm_cache.sh build-ci: unknown flag '$1'" >&2; exit 2 ;;
    esac
    shift
  done

  local stage_dir log_file
  stage_dir=$(mktemp -d)
  log_file=$(mktemp)
  trap 'rm -rf "${stage_dir:-}" "${log_file:-}"' EXIT

  cmd_stage_src "$stage_dir"
  local lock_sha manifests_sha pinned_manifests pinned_hash
  lock_sha=$(cmd_lockfile_sha256)
  manifests_sha=$(cmd_manifests_sha256)
  pinned_manifests=$(json_field manifestsSha256)
  pinned_hash=$(json_field outputHash)

  if ! is_real_hash "$pinned_hash" || [ "$manifests_sha" != "$pinned_manifests" ]; then
    # The test-affected check (check-pin) keeps stale pins off xlab; reaching
    # this means a change bypassed it. Stay non-fatal so the devshells this
    # pipeline also publishes still reach niks3.
    log "WARNING: .xlab/pnpm-deps.json is stale (pinned=${pinned_manifests:-none}, current=$manifests_sha); probing refreshed hash in Tekton without blocking devshell publish"
    if new_hash=$(probe_hash_from_stage "$stage_dir" "$log_file"); then
      log "Refresh .xlab/pnpm-deps.json with:"
      render_meta_json "$lock_sha" "$manifests_sha" "$new_hash" >&2
    else
      log "WARNING: hash probe failed (see tail below); consumers will fall back cleanly"
      tail -n 25 "$log_file" >&2
    fi
    if $strict; then return 1; fi
    return 0
  fi

  local start=$SECONDS store_path
  log "building pnpmDeps (manifestsSha256=$manifests_sha, outputHash=$pinned_hash)"
  store_path=$(nix build --no-link --no-write-lock-file --print-out-paths --print-build-logs \
    --override-input pnpmSrc "path:$stage_dir" \
    "path:$root/.xlab#packages.x86_64-linux.pnpmDeps")
  local elapsed=$((SECONDS - start))
  report_archive_metrics "$store_path" "$elapsed"
}

sub=${1:-help}
[ $# -gt 0 ] && shift
case $sub in
  key) cmd_key "$@" ;;
  manifests-sha256) cmd_manifests_sha256 "$@" ;;
  lockfile-sha256) cmd_lockfile_sha256 "$@" ;;
  stage-src) cmd_stage_src "$@" ;;
  out-path) cmd_out_path "$@" ;;
  check-fresh) cmd_check_fresh "$@" ;;
  check-pin) cmd_check_pin "$@" ;;
  status) cmd_status "$@" ;;
  prefetch) cmd_prefetch "$@" ;;
  restore) cmd_restore "$@" ;;
  build-ci) cmd_build_ci "$@" ;;
  compute-hash) cmd_compute_hash "$@" ;;
  -h | --help | help) sed -n '2,44p' "$0" | sed 's/^# \{0,1\}//' ;;
  *) echo "pnpm_cache.sh: unknown command '$sub'" >&2; exit 2 ;;
esac

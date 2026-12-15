#!/usr/bin/env bash
# Manage the pre-built server TypeScript incremental layer cache
# (`server/node_modules/.cache/paperclip-typecheck/`) published to niks3 from
# Tekton (`.tekton/devshell-cache.yaml`) and restored in fresh agent sandboxes
# and CI pods (APP-4905).
#
# Subcommands:
#   .xlab/typecheck_cache.sh out-path [commit-ref]
#       Print the deterministic /nix/store path for commit-ref (default: HEAD).
#   .xlab/typecheck_cache.sh restore [--fallback-ok] [--base <ref>] [--max-ancestors <n>]
#       Seed server/node_modules/.cache/paperclip-typecheck/ from the local
#       cache dir or niks3 (substitute-only: max-jobs=0, fallback=false),
#       walking up to max-ancestors first-parent commits from base so a
#       cancelled devshell-cache run still hits the nearest published ancestor.
#       Skips if the checkout already has a warm layer cache.
#   .xlab/typecheck_cache.sh save [--fallback-ok] [--base <ref>]
#       Save server/node_modules/.cache/paperclip-typecheck/ into the local
#       cache dir keyed by base commit (no-op if already present).
#   .xlab/typecheck_cache.sh build-ci [--strict]
#       Build and register the deterministic /nix/store typecheck cache path in
#       Tekton (devshell-cache.yaml) so nix-cache-publish-v1 uploads it to
#       niks3. Non-fatal by default unless --strict is passed.
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=${XLAB_TYPECHECK_CACHE_ROOT:-$(cd "$script_dir/.." && pwd)}
cache_version="v1"
archive_name="server-typecheck-cache.tar.zst"
server_cache_rel="server/node_modules/.cache/paperclip-typecheck"
server_cache_dir="$root/$server_cache_rel"

log() {
  printf '::: typecheck-cache: %s\n' "$*" >&2
}

default_local_cache_dir() {
  if [ -n "${XLAB_TYPECHECK_CACHE_DIR:-}" ]; then
    printf '%s' "$XLAB_TYPECHECK_CACHE_DIR"
    return
  fi
  printf '%s' "${XDG_CACHE_HOME:-$HOME/.cache}/paperclip-typecheck"
}

nix_store_args() {
  if [ -n "${XLAB_TYPECHECK_NIX_STORE:-}" ]; then
    printf '%s\n' "--store" "$XLAB_TYPECHECK_NIX_STORE"
  fi
}

# Physical filesystem path for a /nix/store/... path (respects
# XLAB_TYPECHECK_NIX_STORE local-store root used in unit tests).
physical_store_path() {
  local sp=$1
  if [ -n "${XLAB_TYPECHECK_NIX_STORE:-}" ]; then
    printf '%s%s' "${XLAB_TYPECHECK_NIX_STORE%/}" "$sp"
  else
    printf '%s' "$sp"
  fi
}

# Compute the deterministic /nix/store/<32-char-nix32>-paperclip-typecheck-cache-v1-<sha12>
# path from a 40-char commit SHA alone (no nix eval, no repo copy).
store_path_for_commit() {
  local sha=$1
  python3 -I - "$cache_version" "$sha" <<'PY'
import hashlib, re, sys

ver, sha = sys.argv[1], sys.argv[2].strip().lower()
if not re.fullmatch(r"[0-9a-f]{40}", sha):
    sys.exit(1)

nix_b32 = "0123456789abcdfghijklmnpqrsvwxyz"
digest = hashlib.sha256(f"paperclip-typecheck-cache:{ver}:{sha}".encode("utf-8")).digest()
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
name = f"paperclip-typecheck-cache-{ver}-{sha[:12]}"
sys.stdout.write(f"/nix/store/{''.join(out)}-{name}")
PY
}

resolve_commit_sha() {
  local ref=${1:-}
  if [ -n "$ref" ]; then
    git -C "$root" rev-parse --verify --quiet "${ref}^{commit}" 2>/dev/null || return 1
    return 0
  fi
  local mb=""
  if git -C "$root" rev-parse --verify --quiet 'origin/xlab^{commit}' >/dev/null 2>&1; then
    mb=$(git -C "$root" merge-base HEAD origin/xlab 2>/dev/null || true)
    if [ -n "$mb" ]; then printf '%s\n' "$mb"; return 0; fi
    git -C "$root" rev-parse --verify --quiet 'origin/xlab^{commit}' 2>/dev/null && return 0
  fi
  if git -C "$root" rev-parse --verify --quiet 'xlab^{commit}' >/dev/null 2>&1; then
    mb=$(git -C "$root" merge-base HEAD xlab 2>/dev/null || true)
    if [ -n "$mb" ]; then printf '%s\n' "$mb"; return 0; fi
    git -C "$root" rev-parse --verify --quiet 'xlab^{commit}' 2>/dev/null && return 0
  fi
  git -C "$root" rev-parse --verify --quiet 'HEAD^{commit}' 2>/dev/null || return 1
}

cache_is_warm_in_checkout() {
  [ -f "$server_cache_dir/layer-map.json" ] &&
    [ -n "$(find "$server_cache_dir" -maxdepth 1 -type f -name '*.tsbuildinfo' -print -quit 2>/dev/null)" ]
}

pack_cache_archive() {
  local src_dir=$1 out_file=$2
  if [ ! -f "$src_dir/layer-map.json" ]; then
    return 1
  fi
  if [ -z "$(find "$src_dir" -maxdepth 1 -type f -name '*.tsbuildinfo' -print -quit 2>/dev/null)" ]; then
    return 1
  fi
  mkdir -p "$(dirname "$out_file")" || return $?
  local tmp_file="${out_file}.tmp.$$"
  if command -v zstd >/dev/null 2>&1; then
    if ! tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner \
      -cf - -C "$src_dir" . | zstd -T0 -q -f -o "$tmp_file"; then
      rm -f "$tmp_file"
      return 1
    fi
  elif ! tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner \
    -czf "$tmp_file" -C "$src_dir" .; then
    rm -f "$tmp_file"
    return 1
  fi
  if [ ! -s "$tmp_file" ]; then
    rm -f "$tmp_file"
    return 1
  fi
  mv -f "$tmp_file" "$out_file" || { rm -f "$tmp_file"; return 1; }
}

extract_cache_archive() {
  local archive=$1 dest=$2
  if [ ! -s "$archive" ]; then
    return 1
  fi
  local parent staging magic
  parent=$(dirname "$dest")
  mkdir -p "$parent" || return $?
  staging=$(mktemp -d "${parent}/.paperclip-typecheck-restore.XXXXXX") || return $?
  magic=$(od -An -tx1 -N2 "$archive" 2>/dev/null | tr -d ' \n' || true)
  local ok=false
  if [ "$magic" = "1f8b" ]; then
    if tar -xzf "$archive" -C "$staging"; then
      ok=true
    fi
  elif command -v zstd >/dev/null 2>&1; then
    if zstd -d -T0 -q --stdout "$archive" | tar -xf - -C "$staging"; then
      ok=true
    fi
  elif tar --zstd -xf "$archive" -C "$staging"; then
    ok=true
  fi
  if ! $ok || [ ! -f "$staging/layer-map.json" ] ||
    [ -z "$(find "$staging" -maxdepth 1 -type f -name '*.tsbuildinfo' -print -quit 2>/dev/null)" ]; then
    chmod -R u+w "$staging" 2>/dev/null || true
    rm -rf "$staging"
    return 1
  fi
  chmod -R u+w "$staging" || { rm -rf "$staging"; return 1; }
  rm -rf "$dest"
  if ! mv "$staging" "$dest"; then
    rm -rf "$staging"
    return 1
  fi
  return 0
}

configured_substituters() {
  if [ "${XLAB_TYPECHECK_CACHE_SUBSTITUTERS+set}" = set ]; then
    printf '%s' "$XLAB_TYPECHECK_CACHE_SUBSTITUTERS"
    return 0
  fi
  if command -v nix >/dev/null 2>&1; then
    local s1="" s2=""
    s1=$(nix config show substituters 2>/dev/null || true)
    s2=$(nix config show extra-substituters 2>/dev/null || true)
    printf '%s %s' "$s1" "$s2"
  fi
}

realise_store_path() {
  local sp=$1 subs=$2
  local phys
  phys=$(physical_store_path "$sp")
  if [ -f "$phys/$archive_name" ]; then
    return 0
  fi
  if ! command -v nix-store >/dev/null 2>&1; then
    return 1
  fi
  local args=()
  mapfile -t args < <(nix_store_args)
  args+=(--realise "$sp" --option max-jobs 0 --option fallback false --option connect-timeout 5)
  if [ -n "$subs" ]; then
    args+=(--option substituters "$subs" --option extra-substituters "")
  fi
  if [ -n "${XLAB_TYPECHECK_NIX_EXTRA_ARGS:-}" ]; then
    # shellcheck disable=SC2206
    local extra=($XLAB_TYPECHECK_NIX_EXTRA_ARGS)
    args+=("${extra[@]}")
  fi
  nix-store "${args[@]}" >/dev/null 2>&1 && [ -f "$phys/$archive_name" ]
}

# Probe HTTP substituters with lightweight HEAD requests for narinfo files across
# candidate (sha, store_path) pairs. Prints the first matching "sha\tstore_path\tsub_url"
# or nothing if none match (or no HTTP substituter is reachable).
probe_http_candidates() {
  local subs=$1
  python3 -I -c '
import sys, urllib.error, urllib.request

subs = [s.strip().rstrip("/") for s in sys.argv[1].split() if s.strip()]
http_subs = [s for s in subs if s.startswith(("http://", "https://"))]
if not http_subs:
    sys.exit(0)

candidates = []
for raw in sys.stdin:
    raw = raw.strip()
    if not raw or "\t" not in raw:
        continue
    sha, sp = raw.split("\t", 1)
    base = sp.rsplit("/", 1)[-1]
    store_hash = base.split("-", 1)[0]
    candidates.append((sha, sp, store_hash))

unreachable = set()
for sha, sp, store_hash in candidates:
    for sub in http_subs:
        if sub in unreachable:
            continue
        url = f"{sub}/{store_hash}.narinfo"
        req = urllib.request.Request(url, method="HEAD")
        try:
            with urllib.request.urlopen(req, timeout=2) as resp:
                if resp.status == 200:
                    sys.stdout.write(f"{sha}\t{sp}\t{sub}\n")
                    sys.exit(0)
        except urllib.error.HTTPError as err:
            if err.code == 404:
                continue
            unreachable.add(sub)
        except Exception:
            unreachable.add(sub)
' "$subs"
}

write_restore_status() {
  if [ -n "${XLAB_TYPECHECK_RESTORE_STATUS_FILE:-}" ]; then
    printf '%s\n' "$1" >"$XLAB_TYPECHECK_RESTORE_STATUS_FILE" 2>/dev/null || true
  fi
}

cmd_out_path() {
  local ref=${1:-HEAD} sha
  if ! sha=$(resolve_commit_sha "$ref"); then
    echo "typecheck_cache.sh out-path: could not resolve commit '${ref}'" >&2
    exit 2
  fi
  store_path_for_commit "$sha"
  printf '\n'
}

cmd_restore() {
  local fallback_ok=false base_ref="" max_ancestors="${XLAB_TYPECHECK_MAX_ANCESTORS:-10}"
  while [ $# -gt 0 ]; do
    case $1 in
      --fallback-ok) fallback_ok=true; shift ;;
      --base)
        if [ $# -lt 2 ]; then echo "typecheck_cache.sh restore: --base requires an argument" >&2; exit 2; fi
        base_ref=$2; shift 2 ;;
      --base=*) base_ref=${1#--base=}; shift ;;
      --max-ancestors)
        if [ $# -lt 2 ]; then echo "typecheck_cache.sh restore: --max-ancestors requires an argument" >&2; exit 2; fi
        max_ancestors=$2; shift 2 ;;
      --max-ancestors=*) max_ancestors=${1#--max-ancestors=}; shift ;;
      *) echo "typecheck_cache.sh restore: unknown flag '$1'" >&2; exit 2 ;;
    esac
  done

  if [ "${XLAB_TYPECHECK_CACHE:-1}" = "0" ]; then
    write_restore_status disabled
    return 0
  fi

  if cache_is_warm_in_checkout; then
    log "server typecheck cache already warm in checkout; skipping restore"
    write_restore_status warm
    return 0
  fi

  local start=$SECONDS base_sha=""
  if ! base_sha=$(resolve_commit_sha "$base_ref"); then
    log "could not resolve base commit (${base_ref:-default}); continuing cold"
    write_restore_status miss
    $fallback_ok && return 0 || return 1
  fi

  local candidates=()
  mapfile -t candidates < <(git -C "$root" rev-list --first-parent -n "$max_ancestors" "$base_sha" 2>/dev/null || printf '%s\n' "$base_sha")
  if [ ${#candidates[@]} -eq 0 ]; then
    candidates=("$base_sha")
  fi

  local local_dir subs
  local_dir=$(default_local_cache_dir)
  subs=$(configured_substituters)

  local cand_paths=() cand_pairs="" sha sp phys idx=0
  for sha in "${candidates[@]}"; do
    sp=$(store_path_for_commit "$sha") || continue
    cand_paths+=("${idx}"$'\t'"${sha}"$'\t'"${sp}")
    cand_pairs+="${sha}"$'\t'"${sp}"$'\n'
    idx=$((idx + 1))
  done

  # 1. Check local cache dir and already-realised /nix/store paths in ancestor order.
  local entry local_archive hit_sha="" hit_archive="" hit_source="" hit_distance=0
  for entry in "${cand_paths[@]}"; do
    IFS=$'\t' read -r idx sha sp <<<"$entry"
    local_archive="$local_dir/${cache_version}-${sha}.tar.zst"
    if [ -f "$local_archive" ]; then
      hit_sha=$sha
      hit_archive=$local_archive
      hit_source="local:$local_archive"
      hit_distance=$idx
      break
    fi
    phys=$(physical_store_path "$sp")
    if [ -f "$phys/$archive_name" ]; then
      hit_sha=$sha
      hit_archive="$phys/$archive_name"
      hit_source="nix-store:$sp"
      hit_distance=$idx
      break
    fi
    # Stop checking local ancestors once we pass distance 0 if we haven't checked
    # remote niks3 for the exact base commit yet (prefer exact remote over stale local).
    if [ "$idx" -eq 0 ] && [ -n "$subs" ]; then
      break
    fi
  done

  # 2. Check remote substituters (HTTP fast-probe, or direct realise for file:// substituters).
  if [ -z "$hit_archive" ] && [ -n "$subs" ]; then
    local http_hit=""
    if [[ "$subs" == *http://* ]] || [[ "$subs" == *https://* ]]; then
      http_hit=$(printf '%s' "$cand_pairs" | probe_http_candidates "$subs" || true)
      if [ -n "$http_hit" ]; then
        local h_sha h_sp h_sub
        IFS=$'\t' read -r h_sha h_sp h_sub <<<"$http_hit"
        if realise_store_path "$h_sp" "$h_sub"; then
          phys=$(physical_store_path "$h_sp")
          hit_sha=$h_sha
          hit_archive="$phys/$archive_name"
          hit_source="niks3:$h_sp"
          for entry in "${cand_paths[@]}"; do
            IFS=$'\t' read -r idx sha _ <<<"$entry"
            if [ "$sha" = "$h_sha" ]; then hit_distance=$idx; break; fi
          done
        fi
      fi
    fi

    # Non-HTTP substituters (e.g. file:// in unit tests) or fallback if HTTP probe skipped them.
    if [ -z "$hit_archive" ] && [[ "$subs" == *file://* ]]; then
      for entry in "${cand_paths[@]}"; do
        IFS=$'\t' read -r idx sha sp <<<"$entry"
        if realise_store_path "$sp" "$subs"; then
          phys=$(physical_store_path "$sp")
          hit_sha=$sha
          hit_archive="$phys/$archive_name"
          hit_source="nix-substituter:$sp"
          hit_distance=$idx
          break
        fi
      done
    fi
  fi

  # 3. Fallback: check remaining local ancestors (idx > 0) if remote missed.
  if [ -z "$hit_archive" ]; then
    for entry in "${cand_paths[@]}"; do
      IFS=$'\t' read -r idx sha sp <<<"$entry"
      [ "$idx" -gt 0 ] || continue
      local_archive="$local_dir/${cache_version}-${sha}.tar.zst"
      if [ -f "$local_archive" ]; then
        hit_sha=$sha
        hit_archive=$local_archive
        hit_source="local:$local_archive"
        hit_distance=$idx
        break
      fi
      phys=$(physical_store_path "$sp")
      if [ -f "$phys/$archive_name" ]; then
        hit_sha=$sha
        hit_archive="$phys/$archive_name"
        hit_source="nix-store:$sp"
        hit_distance=$idx
        break
      fi
    done
  fi

  if [ -z "$hit_archive" ]; then
    log "miss for base ${base_sha:0:12} (checked ${#cand_paths[@]} commit(s)); server typecheck will run cold"
    write_restore_status miss
    $fallback_ok && return 0 || return 1
  fi

  if ! extract_cache_archive "$hit_archive" "$server_cache_dir"; then
    log "failed to extract $hit_archive; server typecheck will run cold"
    write_restore_status miss
    $fallback_ok && return 0 || return 1
  fi

  local elapsed=$((SECONDS - start)) match_kind="exact"
  if [ "$hit_distance" -gt 0 ]; then
    match_kind="ancestor-${hit_distance}"
  fi
  log "restored ${match_kind} server typecheck cache (${hit_sha:0:12}) from ${hit_source} in ${elapsed}s"
  write_restore_status "$match_kind"
  return 0
}

cmd_save() {
  local fallback_ok=false base_ref="" max_keep="${XLAB_TYPECHECK_CACHE_LOCAL_MAX:-5}"
  while [ $# -gt 0 ]; do
    case $1 in
      --fallback-ok) fallback_ok=true; shift ;;
      --base)
        if [ $# -lt 2 ]; then echo "typecheck_cache.sh save: --base requires an argument" >&2; exit 2; fi
        base_ref=$2; shift 2 ;;
      --base=*) base_ref=${1#--base=}; shift ;;
      *) echo "typecheck_cache.sh save: unknown flag '$1'" >&2; exit 2 ;;
    esac
  done

  if [ "${XLAB_TYPECHECK_CACHE:-1}" = "0" ] || [ "${XLAB_TYPECHECK_CACHE_LOCAL_SAVE:-1}" = "0" ]; then
    return 0
  fi

  if ! cache_is_warm_in_checkout; then
    $fallback_ok && return 0 || return 1
  fi

  local base_sha=""
  if ! base_sha=$(resolve_commit_sha "$base_ref"); then
    $fallback_ok && return 0 || return 1
  fi

  local local_dir dest
  local_dir=$(default_local_cache_dir)
  dest="$local_dir/${cache_version}-${base_sha}.tar.zst"
  if [ -f "$dest" ]; then
    # Touch mtime so LRU pruning keeps active bases warm.
    touch "$dest" 2>/dev/null || true
    return 0
  fi

  local start=$SECONDS
  if ! pack_cache_archive "$server_cache_dir" "$dest"; then
    log "warning: failed to save local typecheck cache to $dest"
    $fallback_ok && return 0 || return 1
  fi

  # Prune oldest local archives beyond max_keep.
  python3 -I - "$local_dir" "$cache_version" "$max_keep" <<'PY' 2>/dev/null || true
import pathlib, sys
d = pathlib.Path(sys.argv[1])
ver = sys.argv[2]
keep = max(1, int(sys.argv[3]))
files = sorted(d.glob(f"{ver}-*.tar.zst"), key=lambda p: p.stat().st_mtime, reverse=True)
for old in files[keep:]:
    try:
        old.unlink()
    except OSError:
        pass
PY

  local bytes
  bytes=$(stat -c%s "$dest" 2>/dev/null || echo 0)
  log "saved local server typecheck cache for ${base_sha:0:12} ($((bytes / 1024)) KiB) in $((SECONDS - start))s"
  return 0
}

register_store_path() {
  local sp=$1 archive_src=$2 commit_sha=$3
  local phys
  phys=$(physical_store_path "$sp")
  local store_args=()
  mapfile -t store_args < <(nix_store_args)

  if nix-store "${store_args[@]}" --query --hash "$sp" >/dev/null 2>&1 && [ -f "$phys/$archive_name" ]; then
    log "store path already registered: $sp"
    return 0
  fi

  if [ -e "$phys" ]; then
    chmod -R u+w "$phys" 2>/dev/null || true
    rm -rf "$phys" || return $?
  fi
  mkdir -p "$phys" || return $?
  cp "$archive_src" "$phys/$archive_name" || return $?
  python3 -I - "$cache_version" "$commit_sha" "$phys/metadata.json" <<'PY' || return $?
import datetime, json, pathlib, sys
ver, sha, out = sys.argv[1:]
payload = {
    "version": ver,
    "commit": sha,
    "createdAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}
pathlib.Path(out).write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
PY
  chmod 444 "$phys/$archive_name" "$phys/metadata.json" || return $?
  # Canonicalize timestamps to epoch 1 (matching Nix's canonicalisePathMetaData)
  # before locking directory permissions and registering via --load-db.
  # Nix 2.34.0 (used by Tekton nix-v1) has a bug in `nix-store --register-validity`
  # where canonicalisePathMetaData is called with logical printStorePath instead
  # of localStore->toRealPath, breaking `--store <local-root>`; `--load-db`
  # skips that buggy canonicalise call while validating and registering the exact
  # NAR hash and size into SQLite.
  python3 -I - "$phys/$archive_name" "$phys/metadata.json" "$phys" <<'PY' || return $?
import os, sys
for p in sys.argv[1:]:
    os.utime(p, (1, 1))
PY
  chmod 555 "$phys" || return $?

  local nar_meta nar_hash nar_size
  if ! nar_meta=$(python3 -I - "$phys" <<'PY'
import hashlib, subprocess, sys
proc = subprocess.Popen(["nix-store", "--dump", sys.argv[1]], stdout=subprocess.PIPE)
assert proc.stdout is not None
h = hashlib.sha256()
size = 0
while True:
    chunk = proc.stdout.read(65536)
    if not chunk:
        break
    h.update(chunk)
    size += len(chunk)
rc = proc.wait()
if rc != 0:
    sys.exit(rc)
print(f"{h.hexdigest()}\t{size}")
PY
  ); then
    chmod -R u+w "$phys" 2>/dev/null || true
    rm -rf "$phys"
    return 1
  fi
  IFS=$'\t' read -r nar_hash nar_size <<<"$nar_meta"

  if ! printf '%s\n%s\n%s\n\n0\n' "$sp" "$nar_hash" "$nar_size" | nix-store "${store_args[@]}" --load-db; then
    chmod -R u+w "$phys" 2>/dev/null || true
    rm -rf "$phys"
    return 1
  fi
  return 0
}

cmd_build_ci() {
  local strict=false skip_install=false skip_typecheck=false
  while [ $# -gt 0 ]; do
    case $1 in
      --strict) strict=true; shift ;;
      --skip-install) skip_install=true; shift ;;
      --skip-typecheck) skip_typecheck=true; shift ;;
      *) echo "typecheck_cache.sh build-ci: unknown flag '$1'" >&2; exit 2 ;;
    esac
  done

  local rc=0
  _build_ci_inner "$skip_install" "$skip_typecheck" || rc=$?
  if [ "$rc" -ne 0 ]; then
    log "WARNING: server typecheck cache publish failed (exit ${rc}); consumers will fall back to cold typecheck"
    if $strict; then return "$rc"; fi
    return 0
  fi
  return 0
}

_build_ci_inner() {
  local skip_install=$1 skip_typecheck=$2
  local start=$SECONDS commit_sha sp subs phys
  commit_sha=$(resolve_commit_sha HEAD) || return $?
  sp=$(store_path_for_commit "$commit_sha") || return $?
  subs=$(configured_substituters)
  phys=$(physical_store_path "$sp")

  if [ -f "$phys/$archive_name" ]; then
    log "typecheck cache already present at $sp"
    return 0
  fi
  if [ -n "$subs" ] && realise_store_path "$sp" "$subs"; then
    log "typecheck cache already published in niks3 at $sp"
    return 0
  fi

  # On Tekton's nixos/nix image, link the FHS dynamic loader so prebuilt native
  # binaries (TypeScript 7 tsc, postinstall tools) can execute.
  if [ ! -e /lib64/ld-linux-x86-64.so.2 ] && [ -w / ] && [ -n "${XLAB_GLIBC:-}" ]; then
    mkdir -p /lib64 || return $?
    ln -s "$XLAB_GLIBC/lib/ld-linux-x86-64.so.2" /lib64/ld-linux-x86-64.so.2 || return $?
  fi

  local tmp_store="" tmp_archive=""
  cleanup_build_ci() {
    if [ -n "${tmp_store:-}" ] && [ -d "$tmp_store" ]; then
      rm -rf "$tmp_store"
    fi
    if [ -n "${tmp_archive:-}" ] && [ -f "$tmp_archive" ]; then
      rm -f "$tmp_archive"
    fi
  }
  trap cleanup_build_ci RETURN

  if ! $skip_install && [ ! -d "$root/node_modules" ]; then
    if [ -z "${npm_config_store_dir:-}" ]; then
      tmp_store=$(mktemp -d "${TMPDIR:-/tmp}/xlab-tc-pnpm-store.XXXXXX") || return $?
      export npm_config_store_dir="$tmp_store"
    fi
    # shellcheck source=pnpm_install.sh
    . "$root/.xlab/pnpm_install.sh" || return $?
    (
      set -euo pipefail
      cd "$root"
      xlab_pnpm_restore "$npm_config_store_dir"
      xlab_pnpm_install --plugin-build-deps
    ) || return $?
  fi

  if ! $skip_typecheck; then
    # Warm-seed from a parent commit on xlab so build-ci itself runs incrementally.
    if git -C "$root" rev-parse --verify --quiet 'HEAD~1^{commit}' >/dev/null 2>&1; then
      XLAB_TYPECHECK_CACHE_LOCAL_SAVE=0 "$0" restore --fallback-ok --base HEAD~1 || true
    fi
    (
      set -euo pipefail
      cd "$root"
      pnpm --filter @paperclipai/paperclip-runner run build:typescript
      pnpm --filter @paperclipai/plugin-sdk ensure-build-deps
      cd "$root/server"
      PAPERCLIP_TYPECHECK_LOW_MEMORY=1 node scripts/typecheck-layers.mjs
    ) || return $?
  fi

  tmp_archive=$(mktemp "${TMPDIR:-/tmp}/xlab-tc-cache.XXXXXX.tar.zst") || return $?
  pack_cache_archive "$server_cache_dir" "$tmp_archive" || return $?
  local bytes
  bytes=$(stat -c%s "$tmp_archive") || return $?
  register_store_path "$sp" "$tmp_archive" "$commit_sha" || return $?
  log "published $sp in $((SECONDS - start))s (archive=$((bytes / 1024)) KiB / ${bytes} B)"
}

sub=${1:-help}
[ $# -gt 0 ] && shift
case $sub in
  out-path) cmd_out_path "$@" ;;
  restore) cmd_restore "$@" ;;
  save) cmd_save "$@" ;;
  build-ci) cmd_build_ci "$@" ;;
  -h | --help | help) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//' ;;
  *) echo "typecheck_cache.sh: unknown command '$sub'" >&2; exit 2 ;;
esac

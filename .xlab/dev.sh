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

has_toolchain() {
  # XLAB_GLIBC alone is not enough: an interactive `nix develop` shell keeps
  # it even after something reset PATH.
  [ -n "${XLAB_GLIBC:-}" ] && command -v cargo >/dev/null 2>&1 && command -v lsof >/dev/null 2>&1
}

enter_toolchain() {
  if has_toolchain; then
    return 0
  fi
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
}

cache_dir=$root/.xlab/.cache
vitest_json_file=$cache_dir/last-vitest.json
failed_tests_file=$cache_dir/failed-tests.txt
pr_check_stamp_file=$cache_dir/pr-check.passed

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
    PAPERCLIP_VITEST_MAX_WORKERS PAPERCLIP_TEST_POSTGRES_TEMPLATE PAPERCLIP_TYPECHECK_LOW_MEMORY
    VITEST_MAX_WORKERS)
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

resolve_base_ref() {
  local requested=${1:-}
  if [ -n "$requested" ]; then
    if git rev-parse --verify --quiet "${requested}^{commit}" >/dev/null 2>&1; then
      printf '%s\n' "$requested"
      return 0
    fi
    echo "dev.sh pr-check: base ref '${requested}' not found" >&2
    return 2
  fi
  if git rev-parse --verify --quiet 'origin/xlab^{commit}' >/dev/null 2>&1; then
    printf '%s\n' "origin/xlab"
    return 0
  fi
  if git rev-parse --verify --quiet 'xlab^{commit}' >/dev/null 2>&1; then
    printf '%s\n' "xlab"
    return 0
  fi
  echo "dev.sh pr-check: could not find default base ref (origin/xlab or xlab); pass --base <ref>" >&2
  return 2
}

workspace_member_dirs() {
  python3 -I - "$root" <<'PY'
import pathlib, sys
repo = pathlib.Path(sys.argv[1])
sys.path.insert(0, str(repo / ".xlab"))
import ci_scope
for info in ci_scope.discover_workspaces(repo).values():
    print(info["dir"])
PY
}

ensure_standalone_installed() {
  local dir=$1
  if [ -d "$dir/node_modules" ]; then return 0; fi
  log "install standalone package ${dir}"
  clean_env pnpm install --dir "$dir" --ignore-workspace --no-lockfile --no-frozen-lockfile
  if [ -f "$root/scripts/link-plugin-dev-sdk.mjs" ]; then
    clean_env node scripts/link-plugin-dev-sdk.mjs
  fi
}

# Route test files identically to .xlab/ci.sh (server/*, workspace tests,
# tests/runner-e2e/* vitest + node:test, standalone package dirs), capture
# vitest JSON reports into .xlab/.cache/last-vitest.json, and print deduped
# repo-relative failed test file paths into $out_failed_file.
# Usage: run_routed_tests_with_report <out_failed_file> <num_extra> [extra...] -- <files...>
run_routed_tests_with_report() {
  local out_failed=$1
  local extra_count=$2
  shift 2
  local extra=()
  local i
  for ((i = 0; i < extra_count; i++)); do
    extra+=("$1")
    shift
  done
  if [ "${1:-}" = "--" ]; then shift; fi
  local files=("$@")

  mkdir -p "$cache_dir"
  local work_tmp
  work_tmp=$(mktemp -d)
  local manifest=$work_tmp/manifest.jsonl
  : >"$manifest"

  local members=()
  mapfile -t members < <(workspace_member_dirs)

  local server_tests=() other_workspace_tests=() runner_e2e_tests=() runner_e2e_node_tests=()
  declare -A standalone_tests=()
  local file dir
  for file in "${files[@]}"; do
    file=${file#./}
    [ -f "$file" ] || continue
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
    if [ "$dir" != . ] && ! printf '%s\n' "${members[@]}" | grep -qxF "$dir"; then
      standalone_tests[$dir]+="${file}"$'\n'
    elif [[ "$file" == server/* ]]; then
      server_tests+=("$file")
    else
      other_workspace_tests+=("$file")
    fi
  done

  record_bucket() {
    local bucket=$1 bdir=$2 rc=$3 jpath=$4
    shift 4
    python3 -I - "$manifest" "$bucket" "$bdir" "$rc" "$jpath" "$@" <<'PY'
import json, sys
manifest, bucket, bdir, rc, jpath = sys.argv[1:6]
files = sys.argv[6:]
with open(manifest, "a", encoding="utf-8") as fh:
    fh.write(json.dumps({
        "bucket": bucket,
        "dir": bdir,
        "exit_code": int(rc),
        "json_path": jpath,
        "files": files,
    }) + "\n")
PY
  }

  local overall_status=0 rc=0 idx=0 jpath
  if [ ${#server_tests[@]} -gt 0 ]; then
    idx=$((idx + 1))
    jpath=$work_tmp/vitest-${idx}.json
    log "test server (${#server_tests[@]} file(s))"
    rc=0
    clean_env pnpm exec vitest run \
      --reporter=default --reporter=json --outputFile.json="$jpath" \
      "${server_tests[@]}" "${extra[@]}" || rc=$?
    record_bucket "server" "." "$rc" "$jpath" "${server_tests[@]}"
    if [ "$rc" -ne 0 ]; then overall_status=$rc; fi
  fi

  if [ ${#other_workspace_tests[@]} -gt 0 ]; then
    idx=$((idx + 1))
    jpath=$work_tmp/vitest-${idx}.json
    log "test workspaces (${#other_workspace_tests[@]} file(s))"
    rc=0
    clean_env env VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-2}" pnpm exec vitest run \
      --reporter=default --reporter=json --outputFile.json="$jpath" \
      "${other_workspace_tests[@]}" "${extra[@]}" || rc=$?
    record_bucket "workspace" "." "$rc" "$jpath" "${other_workspace_tests[@]}"
    if [ "$rc" -ne 0 ]; then overall_status=$rc; fi
  fi

  if [ ${#runner_e2e_tests[@]} -gt 0 ]; then
    idx=$((idx + 1))
    jpath=$work_tmp/vitest-${idx}.json
    log "test runner-e2e (${#runner_e2e_tests[@]} file(s))"
    rc=0
    clean_env env VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-2}" pnpm exec vitest run \
      --config tests/runner-e2e/vitest.config.ts \
      --reporter=default --reporter=json --outputFile.json="$jpath" \
      "${runner_e2e_tests[@]}" "${extra[@]}" || rc=$?
    record_bucket "runner-e2e" "." "$rc" "$jpath" "${runner_e2e_tests[@]}"
    if [ "$rc" -ne 0 ]; then overall_status=$rc; fi
  fi

  if [ ${#runner_e2e_node_tests[@]} -gt 0 ]; then
    log "test runner-e2e node (${#runner_e2e_node_tests[@]} file(s))"
    local nf
    for nf in "${runner_e2e_node_tests[@]}"; do
      rc=0
      clean_env node scripts/ci-profile/node-test.mjs "$nf" || rc=$?
      record_bucket "runner-e2e-node" "." "$rc" "" "$nf"
      if [ "$rc" -ne 0 ]; then overall_status=$rc; fi
    done
  fi

  local sdir
  for sdir in "${!standalone_tests[@]}"; do
    local sfiles=() rel_files=() sf
    mapfile -t sfiles < <(printf '%s' "${standalone_tests[$sdir]}" | grep -v '^$' | sort -u)
    for sf in "${sfiles[@]}"; do
      rel_files+=("${sf#"$sdir"/}")
    done
    ensure_standalone_installed "$sdir"
    idx=$((idx + 1))
    jpath=$work_tmp/vitest-${idx}.json
    log "test ${sdir} (${#sfiles[@]} file(s))"
    rc=0
    clean_env env VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-2}" pnpm --dir "$sdir" exec vitest run \
      --reporter=default --reporter=json --outputFile.json="$jpath" \
      "${rel_files[@]}" "${extra[@]}" || rc=$?
    record_bucket "standalone:${sdir}" "$sdir" "$rc" "$jpath" "${sfiles[@]}"
    if [ "$rc" -ne 0 ]; then overall_status=$rc; fi
  done

  python3 -I - "$root" "$manifest" "$vitest_json_file" "$out_failed" <<'PY'
import json
import os
import pathlib
import sys

repo_root = pathlib.Path(sys.argv[1]).resolve()
manifest_path = pathlib.Path(sys.argv[2])
merged_json_path = pathlib.Path(sys.argv[3])
out_failed_path = pathlib.Path(sys.argv[4])


def normalize_rel(raw_name, bucket_dir):
    if not raw_name:
        return ""
    p = pathlib.Path(raw_name)
    if p.is_absolute():
        candidates = [p, p.resolve()]
    else:
        b = repo_root / bucket_dir if bucket_dir and bucket_dir != "." else repo_root
        if (b / p).exists():
            candidates = [(b / p).resolve()]
        else:
            candidates = [(repo_root / p).resolve()]
    for cand in candidates:
        try:
            rel = cand.relative_to(repo_root).as_posix()
            return rel.lstrip("./")
        except ValueError:
            continue
    text = raw_name.replace("\\", "/")
    root_prefix = repo_root.as_posix().rstrip("/") + "/"
    if text.startswith(root_prefix):
        text = text[len(root_prefix):]
    if text.startswith("./"):
        text = text[2:]
    return text


def entry_failed(entry):
    status = entry.get("status")
    if status == "failed":
        return True
    for assertion in entry.get("assertionResults") or []:
        if isinstance(assertion, dict) and assertion.get("status") == "failed":
            return True
    if status not in ("passed", "skipped", "todo", "pending"):
        return True
    return False


merged_results = []
failed_files = set()
all_zero = True

with manifest_path.open(encoding="utf-8") as fh:
    records = [json.loads(line) for line in fh if line.strip()]

for rec in records:
    rc = rec["exit_code"]
    bdir = rec["dir"]
    jpath = rec["json_path"]
    bucket_files = [f.lstrip("./") for f in rec["files"]]
    if rc != 0:
        all_zero = False

    parsed = None
    if jpath and os.path.isfile(jpath):
        try:
            data = json.loads(pathlib.Path(jpath).read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("testResults"), list):
                parsed = data
        except (OSError, ValueError):
            parsed = None

    if parsed is not None:
        bucket_failed = set()
        bucket_passed = set()
        for entry in parsed["testResults"]:
            if not isinstance(entry, dict):
                continue
            rel = normalize_rel(entry.get("name", ""), bdir)
            entry_copy = dict(entry)
            if rel:
                entry_copy["relativePath"] = rel
            merged_results.append(entry_copy)
            if entry_failed(entry):
                if rel:
                    bucket_failed.add(rel)
            else:
                if rel:
                    bucket_passed.add(rel)
        if rc != 0 and not bucket_failed:
            # Vitest exited non-zero without marking any specific suite failed
            # (e.g., global setup/config crash); conservatively keep any file
            # in this bucket that did not explicitly pass.
            unpassed = [f for f in bucket_files if f not in bucket_passed]
            bucket_failed.update(unpassed or bucket_files)
        failed_files.update(bucket_failed)
    else:
        for f in bucket_files:
            status = "passed" if rc == 0 else "failed"
            merged_results.append({
                "name": str((repo_root / f).resolve()),
                "relativePath": f,
                "status": status,
                "assertionResults": [],
            })
            if rc != 0:
                failed_files.add(f)

passed_suites = sum(1 for r in merged_results if not entry_failed(r))
failed_suites = len(merged_results) - passed_suites
merged_payload = {
    "success": all_zero and len(failed_files) == 0,
    "numTotalTestSuites": len(merged_results),
    "numPassedTestSuites": passed_suites,
    "numFailedTestSuites": failed_suites,
    "testResults": merged_results,
}
merged_json_path.parent.mkdir(parents=True, exist_ok=True)
merged_json_path.write_text(json.dumps(merged_payload, indent=2) + "\n", encoding="utf-8")

sorted_failed = sorted(f for f in failed_files if f)
out_failed_path.write_text(
    "".join(f"{path}\n" for path in sorted_failed),
    encoding="utf-8",
)
PY

  rm -rf "$work_tmp"
  if [ "$overall_status" -ne 0 ] || [ -s "$out_failed" ]; then
    return 1
  fi
  return 0
}

record_pr_check_pass() {
  local is_dirty=$1
  mkdir -p "$cache_dir"
  if [ "$is_dirty" = true ]; then
    rm -f "$pr_check_stamp_file"
    log "pr-check passed, but working tree is dirty — commit changes and re-run .xlab/dev.sh pr-check to stamp HEAD for pre-push"
    return 0
  fi
  local sha ts
  sha=$(git rev-parse HEAD)
  ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  printf '%s %s\n' "$sha" "$ts" >"$pr_check_stamp_file"
  log "pr-check passed and stamped HEAD ${sha:0:12} at ${ts} (.xlab/.cache/pr-check.passed)"
}

cmd_pr_check() {
  local orig_args=("$@")
  local requested_base=""
  while [ $# -gt 0 ]; do
    case $1 in
      --base)
        if [ $# -lt 2 ]; then
          echo "dev.sh pr-check: --base requires a ref argument" >&2
          return 2
        fi
        requested_base=$2
        shift 2
        ;;
      --base=*)
        requested_base=${1#--base=}
        shift
        ;;
      -h | --help)
        echo "Usage: .xlab/dev.sh pr-check [--base <ref>]" >&2
        return 0
        ;;
      *)
        echo "dev.sh pr-check: unknown option '$1' (expected --base <ref>)" >&2
        return 2
        ;;
    esac
  done

  local start=$SECONDS
  local base merge_base
  base=$(resolve_base_ref "$requested_base")
  merge_base=$(git merge-base "$base" HEAD 2>/dev/null || printf '%s\n' "$base")

  local dirty_status is_dirty=false
  dirty_status=$(git status --porcelain)
  if [ -n "$dirty_status" ]; then
    is_dirty=true
    log "WARNING: working tree has uncommitted changes; fork_guard checks committed HEAD only"
  fi

  if [ "${XLAB_PR_CHECK_STATIC_DONE:-0}" != "1" ]; then
    log "pr-check [1/4]: fork-guard (${base}..HEAD)"
    if ! python3 -I "$root/.xlab/fork_guard.py" check "$base" HEAD; then
      rm -f "$pr_check_stamp_file"
      log "pr-check FAILED at fork-guard"
      return 1
    fi

    log "pr-check [2/4]: .xlab Python unit tests"
    if ! env PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s .xlab -p 'test_*.py'; then
      rm -f "$pr_check_stamp_file"
      log "pr-check FAILED at .xlab Python unit tests"
      return 1
    fi
  fi
  unset XLAB_PR_CHECK_STATIC_DONE

  # Collect exact affected tests: committed diff + ci_test_map + uncommitted working-tree tests.
  local committed_tests=() dirty_tests=() mapped="" dirty_mapped=""
  mapfile -t committed_tests < <(git diff --name-only --no-renames --diff-filter=AM "$merge_base" HEAD \
    | grep -E '\.(test|node-test)\.(ts|tsx|mts|js|mjs)$' || true)
  if [ "$is_dirty" = true ]; then
    mapfile -t dirty_tests < <({
      git diff --name-only --no-renames --diff-filter=AM HEAD
      git ls-files --others --exclude-standard
    } | grep -E '\.(test|node-test)\.(ts|tsx|mts|js|mjs)$' | sort -u || true)
  fi

  if ! mapped=$(python3 -I "$root/.xlab/ci_test_map.py" "$merge_base"); then
    rm -f "$pr_check_stamp_file"
    log "pr-check FAILED at ci_test_map.py"
    return 1
  fi

  if [ "$is_dirty" = true ]; then
    dirty_mapped=$(python3 -I - "$root" <<'PY'
import pathlib, subprocess, sys
repo = pathlib.Path(sys.argv[1])
sys.path.insert(0, str(repo / ".xlab"))
import ci_test_map
changed = set()
for args in (
    ("diff", "--name-only", "--no-renames", "HEAD"),
    ("ls-files", "--others", "--exclude-standard"),
):
    out = subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout
    changed.update(line for line in out.splitlines() if line)
if not changed:
    sys.exit(0)
tracked = ci_test_map.git_lines("ls-files")
tests, _ = ci_test_map.select(ci_test_map.parse(ci_test_map.MAP.read_text()), sorted(changed), tracked)
for t in tests:
    print(t)
PY
)
  fi

  local tests=() f
  while IFS= read -r f; do
    if [ -n "$f" ] && [ -f "$f" ]; then
      tests+=("$f")
    fi
  done < <({
    if [ ${#committed_tests[@]} -gt 0 ]; then printf '%s\n' "${committed_tests[@]}"; fi
    if [ ${#dirty_tests[@]} -gt 0 ]; then printf '%s\n' "${dirty_tests[@]}"; fi
    if [ -n "$mapped" ]; then printf '%s\n' "$mapped"; fi
    if [ -n "$dirty_mapped" ]; then printf '%s\n' "$dirty_mapped"; fi
  } | grep -v '^$' | sort -u || true)

  local tests_tmp scope_json
  tests_tmp=$(mktemp)
  if [ ${#tests[@]} -gt 0 ]; then
    printf '%s\n' "${tests[@]}" >"$tests_tmp"
  fi

  if [ "$is_dirty" = true ]; then
    scope_json=$(python3 -I - "$root" "$merge_base" "$tests_tmp" <<'PY'
import json, pathlib, subprocess, sys
repo = pathlib.Path(sys.argv[1])
merge_base = sys.argv[2]
tests_file = pathlib.Path(sys.argv[3])
sys.path.insert(0, str(repo / ".xlab"))
import ci_scope

changed = set()
for args in (
    ("diff", "--name-only", "--no-renames", merge_base, "HEAD"),
    ("diff", "--name-only", "--no-renames", "HEAD"),
    ("ls-files", "--others", "--exclude-standard"),
):
    out = subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout
    changed.update(line for line in out.splitlines() if line)
selected_tests = [line.strip() for line in tests_file.read_text(encoding="utf-8").splitlines() if line.strip()]
packages = ci_scope.discover_workspaces(repo)
plan = ci_scope.plan_scope(sorted(changed), packages, selected_tests=selected_tests, repo_root=repo)
print(
    f"::: ci-scope: mode={plan['mode']} ({plan['reason']}); "
    f"typecheck={len(plan['typecheck_packages'])}/{len(packages)} "
    f"build={len(plan['build_packages'])}/{len(packages)} "
    f"standalone={len(plan['standalone_dirs'])} "
    f"runner_rust={'yes' if plan['needs_runner_rust'] else 'no'}",
    file=sys.stderr,
)
print(json.dumps(plan))
PY
)
  else
    scope_json=$(python3 -I "$root/.xlab/ci_scope.py" plan "$merge_base" --tests-file "$tests_tmp")
  fi
  rm -f "$tests_tmp"

  local scope_mode scope_reason needs_runner_ts_deps needs_runner_rust
  local tc_packages=() standalone_dirs=()
  scope_mode=$(python3 -I -c 'import json,sys; print(json.load(sys.stdin)["mode"])' <<<"$scope_json")
  scope_reason=$(python3 -I -c 'import json,sys; print(json.load(sys.stdin)["reason"])' <<<"$scope_json")
  needs_runner_ts_deps=$(python3 -I -c 'import json,sys; print("true" if json.load(sys.stdin)["needs_runner_ts_deps"] else "false")' <<<"$scope_json")
  needs_runner_rust=$(python3 -I -c 'import json,sys; print("true" if json.load(sys.stdin)["needs_runner_rust"] else "false")' <<<"$scope_json")
  mapfile -t tc_packages < <(python3 -I -c 'import json,sys; print("\n".join(json.load(sys.stdin)["typecheck_packages"]))' <<<"$scope_json" | grep -v '^$' || true)
  mapfile -t standalone_dirs < <(python3 -I -c 'import json,sys; print("\n".join(json.load(sys.stdin)["standalone_dirs"]))' <<<"$scope_json" | grep -v '^$' || true)

  if [ "$scope_mode" = skip ]; then
    log "pr-check fast-skip: ${scope_reason} (no install, typecheck or vitest needed)"
    rm -f "$failed_tests_file"
    record_pr_check_pass "$is_dirty"
    log "pr-check done in $((SECONDS - start))s"
    return 0
  fi

  # Code or tests changed: ensure we have the Nix toolchain before install/typecheck/vitest.
  export XLAB_PR_CHECK_STATIC_DONE=1
  if [ ${#orig_args[@]} -gt 0 ]; then
    enter_toolchain pr-check "${orig_args[@]}"
  else
    enter_toolchain pr-check
  fi
  unset XLAB_PR_CHECK_STATIC_DONE

  if [ "$needs_runner_rust" = true ]; then
    XLAB_DEV_RUNNERD=1 prepare
  else
    prepare
    if [ "$needs_runner_ts_deps" = true ]; then
      log "prep @paperclipai/paperclip-runner TypeScript dist"
      clean_env pnpm --filter @paperclipai/paperclip-runner run build:typescript
    fi
  fi

  log "pr-check [3/4]: scoped typecheck (${#tc_packages[@]} workspace package(s), ${#standalone_dirs[@]} standalone dir(s))"
  local tc_status=0 pkg script sdir
  for pkg in "${tc_packages[@]}"; do
    script=typecheck
    if [ "$pkg" = "@paperclipai/paperclip-runner" ] && [ "$needs_runner_rust" != true ]; then
      script=typecheck:typescript
    fi
    log "typecheck ${pkg} (${script})"
    clean_env env PAPERCLIP_TYPECHECK_LOW_MEMORY=1 pnpm --filter "$pkg" run "$script" || tc_status=$?
  done
  for sdir in "${standalone_dirs[@]}"; do
    ensure_standalone_installed "$sdir"
    if python3 -I - "$sdir/package.json" <<'PY'
import json, sys
data = json.loads(open(sys.argv[1], encoding="utf-8").read())
sys.exit(0 if (data.get("scripts") or {}).get("typecheck") else 1)
PY
    then
      log "typecheck ${sdir}"
      clean_env pnpm --dir "$sdir" run typecheck || tc_status=$?
    fi
  done
  if [ "$tc_status" -ne 0 ]; then
    rm -f "$pr_check_stamp_file"
    log "pr-check FAILED during scoped typecheck (exit ${tc_status}) after $((SECONDS - start))s"
    return "$tc_status"
  fi

  log "pr-check [4/4]: affected tests (${#tests[@]} file(s))"
  if [ ${#tests[@]} -eq 0 ]; then
    log "pr-check: no affected test files to run"
    rm -f "$failed_tests_file"
    record_pr_check_pass "$is_dirty"
    log "pr-check done in $((SECONDS - start))s"
    return 0
  fi

  local run_failed_tmp
  run_failed_tmp=$(mktemp)
  local test_status=0
  run_routed_tests_with_report "$run_failed_tmp" 0 -- "${tests[@]}" || test_status=$?

  if [ "$test_status" -eq 0 ] && [ ! -s "$run_failed_tmp" ]; then
    rm -f "$run_failed_tmp" "$failed_tests_file"
    record_pr_check_pass "$is_dirty"
    log "pr-check passed (0 failed test files) in $((SECONDS - start))s"
    return 0
  fi

  mkdir -p "$cache_dir"
  cp "$run_failed_tmp" "$failed_tests_file"
  rm -f "$run_failed_tmp" "$pr_check_stamp_file"

  local failed_list=()
  mapfile -t failed_list < <(grep -v '^$' "$failed_tests_file" || true)
  log "pr-check FAILED (${#failed_list[@]} failed test file(s)) after $((SECONDS - start))s:"
  for f in "${failed_list[@]}"; do
    printf '  - %s\n' "$f" >&2
  done
  log "Run: .xlab/dev.sh retry-failed"
  return 1
}

cmd_retry_failed() {
  local extra=()
  while [ $# -gt 0 ]; do
    case $1 in
      --) shift; extra=("$@"); break ;;
      -h | --help)
        echo "Usage: .xlab/dev.sh retry-failed [-- <vitest args>]" >&2
        return 0
        ;;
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
    if [ -f "$f" ]; then
      existing_files+=("$f")
    else
      log "ignoring removed test file from failed-tests.txt: ${f}"
    fi
  done

  if [ ${#existing_files[@]} -eq 0 ]; then
    rm -f "$failed_tests_file"
    log "All recorded failed test files no longer exist. Run .xlab/dev.sh pr-check"
    return 0
  fi

  if [ ${#extra[@]} -gt 0 ]; then
    enter_toolchain retry-failed -- "${extra[@]}"
  else
    enter_toolchain retry-failed
  fi

  prepare
  local start=$SECONDS
  log "retry-failed: re-running ${#existing_files[@]} failed test file(s)"

  local run_failed_tmp
  run_failed_tmp=$(mktemp)
  local status=0
  if [ ${#extra[@]} -gt 0 ]; then
    run_routed_tests_with_report "$run_failed_tmp" "${#extra[@]}" "${extra[@]}" -- "${existing_files[@]}" || status=$?
  else
    run_routed_tests_with_report "$run_failed_tmp" 0 -- "${existing_files[@]}" || status=$?
  fi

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
    # Non-zero exit without explicit per-file failures: preserve the attempted list.
    printf '%s\n' "${existing_files[@]}" >"$failed_tests_file"
    still_failed=("${existing_files[@]}")
  fi

  local passed_now=$(( ${#existing_files[@]} - ${#still_failed[@]} ))
  log "retry-failed: ${passed_now}/${#existing_files[@]} passed, ${#still_failed[@]} still failing after $((SECONDS - start))s:"
  for f in "${still_failed[@]}"; do
    printf '  - %s\n' "$f" >&2
  done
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

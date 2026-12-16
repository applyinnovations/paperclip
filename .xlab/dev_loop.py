#!/usr/bin/env python3
"""Helpers for `.xlab/dev.sh pr-check` and `.xlab/dev.sh retry-failed`.

Stdlib only. Subcommands:

  dev_loop.py plan BASE_REF [--dirty]
      Compute affected test files (committed diff + ci-test-map + optional
      working-tree files) and the ci_scope execution plan; print JSON to stdout.
  dev_loop.py plan-field PLAN_JSON FIELD
      Print a scalar field (booleans as true/false) or one list item per line.
  dev_loop.py run-typecheck PLAN_JSON
      Run scoped/full low-memory typecheck for planned workspace and standalone dirs.
  dev_loop.py run-builds PLAN_JSON
      Run scoped/full emit-only builds (PAPERCLIP_TSC_EMIT_ONLY=1) and standalone
      package builds matching .xlab/ci.sh.
  dev_loop.py run-tests MERGED_JSON OUT_FAILED [--extra ARG...] -- FILE...
      Route test files into ci.sh buckets, run vitest/node:test, merge Vitest
      JSON reports into MERGED_JSON, and write deduped failed paths to OUT_FAILED.
  dev_loop.py stamp-pass CACHE_DIR [--dirty]
      Record HEAD SHA + UTC timestamp into CACHE_DIR/pr-check.passed when clean,
      or clear the stamp and warn when dirty.
"""

import datetime
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
REPO_ROOT = HERE.parent

if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import ci_scope  # noqa: E402
import ci_test_map  # noqa: E402

TEST_FILE_RE = re.compile(r"\.(test|node-test)\.(ts|tsx|mts|js|mjs)$")
NODE_TEST_IMPORT_RE = re.compile(r"""from\s+['"]node:test['"]""")

# Measured peak RSS per layer for `server/scripts/typecheck-layers.mjs --checkers 2`
# with PAPERCLIP_TYPECHECK_LOW_MEMORY=0 in a 4 CPU / 12 GiB sandbox (APP-4905):
#   cold: 5.59 GiB peak (`cycle`; 3.1-4.1 GiB other layers), 167 s vs 212 s single-threaded
#   warm: 1.10 GiB peak, 15 s vs 29 s single-threaded
# Keep single-threaded mode below 10 GiB (e.g. 8 GiB sandboxes) and honor any
# explicit PAPERCLIP_TYPECHECK_LOW_MEMORY set by the caller.
CHECKERS_2_MIN_MEMORY_BYTES = 10 * 1024 ** 3
SERVER_LAYER_TYPECHECK_CMD = "node scripts/typecheck-layers.mjs"
_UNSET = object()


def cgroup_memory_limit_bytes():
    """Return this cgroup's memory limit in bytes, or None when unlimited."""
    for path in (
        "/sys/fs/cgroup/memory.max",
        "/sys/fs/cgroup/memory/memory.limit_in_bytes",
    ):
        try:
            text = pathlib.Path(path).read_text(encoding="utf-8").strip()
        except OSError:
            continue
        if not text or text == "max":
            return None
        try:
            val = int(text)
        except ValueError:
            return None
        if val <= 0 or val >= (1 << 60):
            return None
        return val
    return None


def resolve_typecheck_low_memory(env=None, memory_limit=_UNSET):
    """Return (low_memory_value, use_checkers_2) for local typecheck runs."""
    env = os.environ if env is None else env
    explicit = env.get("PAPERCLIP_TYPECHECK_LOW_MEMORY")
    if explicit in ("0", "1"):
        return explicit, explicit == "0"
    limit = cgroup_memory_limit_bytes() if memory_limit is _UNSET else memory_limit
    if limit is None or limit >= CHECKERS_2_MIN_MEMORY_BYTES:
        return "0", True
    return "1", False


def log(msg):
    print(f"::: {msg}", file=sys.stderr, flush=True)


def git_lines(repo_root, *args):
    result = subprocess.run(
        ["git", *args],
        cwd=repo_root,
        check=True,
        capture_output=True,
        text=True,
    )
    return [line for line in result.stdout.splitlines() if line]


def package_has_script(pkg_json_path, script_name):
    pkg = pathlib.Path(pkg_json_path)
    if not pkg.is_file():
        return False
    data = json.loads(pkg.read_text(encoding="utf-8"))
    return bool((data.get("scripts") or {}).get(script_name))


def run_cmd(cmd, repo_root, extra_env=None):
    env = os.environ.copy()
    if extra_env:
        env.update(extra_env)
    return subprocess.run(cmd, cwd=repo_root, env=env).returncode


def ensure_standalone_installed(sdir, repo_root):
    repo_root = pathlib.Path(repo_root)
    if (repo_root / sdir / "node_modules").is_dir():
        return 0
    log(f"install standalone package {sdir}")
    rc = run_cmd(
        ["pnpm", "install", "--dir", sdir, "--ignore-workspace", "--no-lockfile", "--no-frozen-lockfile"],
        repo_root,
    )
    if rc != 0:
        return rc
    linker = repo_root / "scripts" / "link-plugin-dev-sdk.mjs"
    if linker.is_file():
        return run_cmd(["node", "scripts/link-plugin-dev-sdk.mjs"], repo_root)
    return 0


def compute_plan(merge_base, dirty=False, repo_root=REPO_ROOT):
    """Build the local pr-check plan combining ci_test_map and ci_scope."""
    repo_root = pathlib.Path(repo_root).resolve()

    committed_changed = git_lines(
        repo_root, "diff", "--name-only", "--no-renames", merge_base, "HEAD"
    )
    committed_am = git_lines(
        repo_root, "diff", "--name-only", "--no-renames", "--diff-filter=AM", merge_base, "HEAD"
    )

    all_changed = set(committed_changed)
    candidate_tests = {p for p in committed_am if TEST_FILE_RE.search(p)}

    if dirty:
        wt_changed = git_lines(repo_root, "diff", "--name-only", "--no-renames", "HEAD")
        wt_am = git_lines(repo_root, "diff", "--name-only", "--no-renames", "--diff-filter=AM", "HEAD")
        untracked = git_lines(repo_root, "ls-files", "--others", "--exclude-standard")
        all_changed.update(wt_changed)
        all_changed.update(untracked)
        candidate_tests.update(p for p in wt_am if TEST_FILE_RE.search(p))
        candidate_tests.update(p for p in untracked if TEST_FILE_RE.search(p))

    map_path = repo_root / ".xlab" / "ci-test-map.txt"
    rules = ci_test_map.parse(map_path.read_text(encoding="utf-8"))
    tracked = git_lines(repo_root, "ls-files")
    mapped, report = ci_test_map.select(rules, sorted(all_changed), tracked)
    for line in report:
        log(line)
    candidate_tests.update(mapped)

    selected_tests = sorted(p for p in candidate_tests if (repo_root / p).is_file())

    packages = ci_scope.discover_workspaces(repo_root)
    plan = ci_scope.plan_scope(
        sorted(all_changed),
        packages,
        selected_tests=selected_tests,
        repo_root=repo_root,
    )
    server_pkg = repo_root / "server" / "package.json"
    fast_cmd = ci_scope.server_fast_build_command(server_pkg) if server_pkg.is_file() else None
    fast_tc_cmd = ci_scope.server_fast_typecheck_command(server_pkg) if server_pkg.is_file() else None

    plan["tests"] = selected_tests
    plan["merge_base"] = merge_base
    plan["server_fast_build_cmd"] = fast_cmd or ""
    plan["server_fast_typecheck_cmd"] = fast_tc_cmd or ""
    plan["total_workspace_packages"] = len(packages)
    return plan


def route_tests(files, repo_root=REPO_ROOT):
    """Split test files into ci.sh buckets."""
    repo_root = pathlib.Path(repo_root).resolve()
    packages = ci_scope.discover_workspaces(repo_root)
    workspace_dirs = {info["dir"] for info in packages.values()}

    routed = {
        "server": [],
        "workspace": [],
        "runner_pkg": [],
        "runner_e2e": [],
        "runner_e2e_node": [],
        "root_node": [],
        "script_node": [],
        "standalone": {},
    }
    seen = set()
    for raw in files:
        rel = raw.lstrip("./")
        if not rel or rel in seen:
            continue
        seen.add(rel)
        full = repo_root / rel
        if not full.is_file():
            continue

        if rel.startswith("packages/paperclip-runner/"):
            if rel.endswith(".mjs") and NODE_TEST_IMPORT_RE.search(full.read_text(encoding="utf-8")):
                routed["root_node"].append(rel)
            else:
                routed["runner_pkg"].append(rel)
            continue

        if rel.startswith("tests/runner-e2e/"):
            try:
                content = full.read_text(encoding="utf-8", errors="replace")
            except OSError:
                content = ""
            if NODE_TEST_IMPORT_RE.search(content):
                routed["runner_e2e_node"].append(rel)
            else:
                routed["runner_e2e"].append(rel)
            continue

        if rel.startswith("scripts/"):
            try:
                content = full.read_text(encoding="utf-8", errors="replace")
            except OSError:
                content = ""
            if NODE_TEST_IMPORT_RE.search(content):
                routed["script_node"].append(rel)
                continue

        parent = pathlib.PurePosixPath(rel).parent
        pkg_dir = None
        while str(parent) not in ("", "."):
            candidate = parent.as_posix()
            if (repo_root / candidate / "package.json").is_file():
                pkg_dir = candidate
                break
            parent = parent.parent

        if pkg_dir is None:
            try:
                content = full.read_text(encoding="utf-8", errors="replace")
            except OSError:
                content = ""
            if NODE_TEST_IMPORT_RE.search(content):
                routed["root_node"].append(rel)
                continue

        if pkg_dir is not None and pkg_dir not in workspace_dirs:
            routed["standalone"].setdefault(pkg_dir, []).append(rel)
        elif rel.startswith("server/"):
            routed["server"].append(rel)
        else:
            routed["workspace"].append(rel)

    return routed


def normalize_rel(raw_name, bucket_dir, repo_root):
    """Normalize a Vitest test file path to a repo-relative POSIX path."""
    if not raw_name:
        return ""
    repo_root = pathlib.Path(repo_root).resolve()
    p = pathlib.Path(raw_name)
    if p.is_absolute():
        candidates = [p, p.resolve()]
    else:
        base = repo_root / bucket_dir if bucket_dir and bucket_dir != "." else repo_root
        candidates = [(base / p).resolve()] if (base / p).exists() else [(repo_root / p).resolve()]
    for cand in candidates:
        try:
            return cand.relative_to(repo_root).as_posix().lstrip("./")
        except ValueError:
            continue
    text = raw_name.replace("\\", "/")
    prefix = repo_root.as_posix().rstrip("/") + "/"
    if text.startswith(prefix):
        text = text[len(prefix):]
    if text.startswith("./"):
        text = text[2:]
    return text


def entry_failed(entry):
    """Return True if a Vitest testResults entry represents a failure."""
    status = entry.get("status")
    if status == "failed":
        return True
    for assertion in entry.get("assertionResults") or []:
        if isinstance(assertion, dict) and assertion.get("status") == "failed":
            return True
    if status not in ("passed", "skipped", "todo", "pending"):
        return True
    return False


def aggregate_vitest_reports(records, merged_json_path, out_failed_path, repo_root=REPO_ROOT):
    """Merge per-bucket Vitest JSON outputs and extract deduped failed file paths."""
    repo_root = pathlib.Path(repo_root).resolve()
    merged_json_path = pathlib.Path(merged_json_path)
    out_failed_path = pathlib.Path(out_failed_path)

    merged_results = []
    failed_files = set()
    all_zero = True

    for rec in records:
        rc = int(rec["exit_code"])
        bdir = rec.get("dir", ".")
        jpath = rec.get("json_path", "")
        bucket_files = [f.lstrip("./") for f in rec.get("files", [])]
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
                rel = normalize_rel(entry.get("name", ""), bdir, repo_root)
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
    out_failed_path.write_text("".join(f"{path}\n" for path in sorted_failed), encoding="utf-8")
    return sorted_failed, merged_payload


def cmd_plan(argv):
    if not argv:
        print("usage: dev_loop.py plan BASE_REF [--dirty]", file=sys.stderr)
        return 2
    merge_base = argv[0]
    dirty = False
    for arg in argv[1:]:
        if arg == "--dirty":
            dirty = True
        else:
            print(f"dev_loop.py plan: unknown arg {arg}", file=sys.stderr)
            return 2
    try:
        plan = compute_plan(merge_base, dirty=dirty, repo_root=REPO_ROOT)
    except ci_test_map.MapError as err:
        log(f"ci-test-map.txt: {err}")
        return 1

    total = plan["total_workspace_packages"]
    log(
        f"ci-scope: mode={plan['mode']} ({plan['reason']}); "
        f"typecheck={len(plan['typecheck_packages'])}/{total} "
        f"build={len(plan['build_packages'])}/{total} "
        f"standalone={len(plan['standalone_dirs'])} "
        f"runner_rust={'yes' if plan['needs_runner_rust'] else 'no'}"
    )
    print(json.dumps(plan))
    return 0


def cmd_plan_field(argv):
    if len(argv) != 2:
        print("usage: dev_loop.py plan-field PLAN_JSON FIELD", file=sys.stderr)
        return 2
    plan = json.loads(pathlib.Path(argv[0]).read_text(encoding="utf-8"))
    val = plan.get(argv[1])
    if isinstance(val, bool):
        print("true" if val else "false")
    elif isinstance(val, list):
        for item in val:
            if item:
                print(item)
    elif val is not None:
        print(val)
    return 0


def cmd_run_typecheck(argv):
    if len(argv) != 1:
        print("usage: dev_loop.py run-typecheck PLAN_JSON", file=sys.stderr)
        return 2
    plan = json.loads(pathlib.Path(argv[0]).read_text(encoding="utf-8"))
    mode = plan.get("mode", "full")
    tc_packages = plan.get("typecheck_packages") or []
    standalone_dirs = plan.get("standalone_dirs") or []
    needs_plugin_sdk_deps = bool(plan.get("needs_plugin_sdk_deps"))
    needs_runner_ts_deps = bool(plan.get("needs_runner_ts_deps"))
    needs_runner_rust = bool(plan.get("needs_runner_rust"))
    merge_base = plan.get("merge_base") or ""
    server_fast_tc_cmd = (plan.get("server_fast_typecheck_cmd") or "").strip()

    low_mem, use_checkers_2 = resolve_typecheck_low_memory()
    tc_cache_script = REPO_ROOT / ".xlab" / "typecheck_cache.sh"
    tc_cache_enabled = (
        os.environ.get("XLAB_TYPECHECK_CACHE", "1") != "0"
        and tc_cache_script.is_file()
        and os.access(tc_cache_script, os.X_OK)
    )

    log(f"pr-check [3/5]: scoped typecheck ({len(tc_packages)} workspace package(s), {len(standalone_dirs)} standalone dir(s))")
    status = 0
    for pkg in tc_packages:
        if pkg == ci_scope.SERVER_PACKAGE:
            if tc_cache_enabled:
                restore_cmd = [str(tc_cache_script), "restore", "--fallback-ok"]
                if merge_base:
                    restore_cmd.extend(["--base", merge_base])
                run_cmd(restore_cmd, REPO_ROOT)

            can_skip_prep = (
                mode == "scoped"
                and needs_plugin_sdk_deps
                and needs_runner_ts_deps
                and not needs_runner_rust
                and bool(server_fast_tc_cmd)
            )
            if can_skip_prep:
                cmd_str = server_fast_tc_cmd
                server_env = {"PAPERCLIP_TYPECHECK_LOW_MEMORY": low_mem}
                if use_checkers_2 and cmd_str == SERVER_LAYER_TYPECHECK_CMD:
                    cmd_str = f"{cmd_str} --checkers 2"
                    log(f"typecheck {pkg} (fast: {cmd_str}, prep already built)")
                else:
                    log(f"typecheck {pkg} (fast: {cmd_str}, prep already built)")
                rc = run_cmd(
                    ["bash", "-euo", "pipefail", "-c", 'cd server && eval "$1"', "_", cmd_str],
                    REPO_ROOT,
                    server_env,
                )
            else:
                # Fallback invokes server/package.json typecheck directly, which does
                # not cap --checkers; keep low-memory mode unless explicitly overridden.
                explicit_low = os.environ.get("PAPERCLIP_TYPECHECK_LOW_MEMORY")
                fallback_low = explicit_low if explicit_low in ("0", "1") else "1"
                log(f"typecheck {pkg} (typecheck)")
                rc = run_cmd(
                    ["pnpm", "--filter", pkg, "run", "typecheck"],
                    REPO_ROOT,
                    {"PAPERCLIP_TYPECHECK_LOW_MEMORY": fallback_low},
                )

            if rc == 0 and tc_cache_enabled and os.environ.get("XLAB_TYPECHECK_CACHE_LOCAL_SAVE", "1") != "0":
                save_cmd = [str(tc_cache_script), "save", "--fallback-ok"]
                if merge_base:
                    save_cmd.extend(["--base", merge_base])
                run_cmd(save_cmd, REPO_ROOT)
            if rc != 0:
                status = rc
            continue

        script = "typecheck:typescript" if (pkg == ci_scope.RUNNER_PACKAGE and not needs_runner_rust) else "typecheck"
        log(f"typecheck {pkg} ({script})")
        rc = run_cmd(["pnpm", "--filter", pkg, "run", script], REPO_ROOT, {"PAPERCLIP_TYPECHECK_LOW_MEMORY": low_mem})
        if rc != 0:
            status = rc

    for sdir in standalone_dirs:
        rc = ensure_standalone_installed(sdir, REPO_ROOT)
        if rc != 0:
            status = rc
            continue
        if package_has_script(REPO_ROOT / sdir / "package.json", "typecheck"):
            log(f"typecheck {sdir}")
            rc = run_cmd(["pnpm", "--dir", sdir, "run", "typecheck"], REPO_ROOT)
            if rc != 0:
                status = rc

    return status


def cmd_run_builds(argv):
    if len(argv) != 1:
        print("usage: dev_loop.py run-builds PLAN_JSON", file=sys.stderr)
        return 2
    plan = json.loads(pathlib.Path(argv[0]).read_text(encoding="utf-8"))
    mode = plan.get("mode", "full")
    build_packages = plan.get("build_packages") or []
    standalone_dirs = plan.get("standalone_dirs") or []
    needs_runner_rust = bool(plan.get("needs_runner_rust"))
    server_fast_cmd = plan.get("server_fast_build_cmd") or ""
    ws_conc = os.environ.get("CI_WORKSPACE_CONCURRENCY", "2")

    log(f"pr-check [4/5]: planned build ({mode}: {len(build_packages)} workspace package(s), {len(standalone_dirs)} standalone dir(s))")
    status = 0
    emit_env = {"PAPERCLIP_TSC_EMIT_ONLY": "1"}

    if mode == "scoped":
        if build_packages:
            other_filters = []
            has_server = False
            has_runner = False
            for pkg in build_packages:
                if pkg == ci_scope.SERVER_PACKAGE:
                    has_server = True
                else:
                    if pkg == ci_scope.RUNNER_PACKAGE:
                        has_runner = True
                    other_filters.extend(["--filter", pkg])

            if other_filters:
                log(f"build workspace packages ({' '.join(other_filters)})")
                rc = run_cmd(["pnpm", f"--workspace-concurrency={ws_conc}", *other_filters, "build"], REPO_ROOT, emit_env)
                if rc != 0:
                    status = rc
            if needs_runner_rust and not has_runner and not has_server:
                log(f"build {ci_scope.RUNNER_PACKAGE}")
                rc = run_cmd(["pnpm", "--filter", ci_scope.RUNNER_PACKAGE, "build"], REPO_ROOT)
                if rc != 0:
                    status = rc
            if has_server:
                if needs_runner_rust:
                    log(f"build {ci_scope.SERVER_PACKAGE}")
                    rc = run_cmd(["pnpm", "--filter", ci_scope.SERVER_PACKAGE, "build"], REPO_ROOT, emit_env)
                elif server_fast_cmd:
                    log(f"build {ci_scope.SERVER_PACKAGE} (runner rust unchanged)")
                    rc = run_cmd(["bash", "-euo", "pipefail", "-c", 'cd server && eval "$1"', "_", server_fast_cmd], REPO_ROOT, emit_env)
                else:
                    log(f"build {ci_scope.SERVER_PACKAGE}")
                    rc = run_cmd(["pnpm", "--filter", ci_scope.SERVER_PACKAGE, "build"], REPO_ROOT, emit_env)
                if rc != 0:
                    status = rc
        else:
            log("build skipped: no workspace packages affected")
    else:
        log("build full workspace (emit-only)")
        rc = run_cmd(["pnpm", "-r", f"--workspace-concurrency={ws_conc}", "build"], REPO_ROOT, emit_env)
        if rc != 0:
            status = rc

    for sdir in standalone_dirs:
        rc = ensure_standalone_installed(sdir, REPO_ROOT)
        if rc != 0:
            status = rc
            continue
        if package_has_script(REPO_ROOT / sdir / "package.json", "build"):
            log(f"build {sdir}")
            rc = run_cmd(["pnpm", "--dir", sdir, "run", "build"], REPO_ROOT)
            if rc != 0:
                status = rc

    return status


def cmd_run_tests(argv):
    if len(argv) < 2:
        print("usage: dev_loop.py run-tests MERGED_JSON OUT_FAILED [--extra ARG...] -- FILE...", file=sys.stderr)
        return 2
    merged_json = pathlib.Path(argv[0])
    out_failed = pathlib.Path(argv[1])
    extra = []
    files = []
    i = 2
    while i < len(argv):
        if argv[i] == "--":
            files = argv[i + 1:]
            break
        if argv[i] == "--extra" and i + 1 < len(argv):
            extra.append(argv[i + 1])
            i += 2
        else:
            files.append(argv[i])
            i += 1

    routed = route_tests(files, repo_root=REPO_ROOT)
    work_tmp = pathlib.Path(tempfile.mkdtemp(prefix="xlab-vitest-"))
    records = []
    overall_status = 0
    max_workers = os.environ.get("VITEST_MAX_WORKERS", "2")
    idx = 0

    try:
        if routed["server"]:
            idx += 1
            jpath = str(work_tmp / f"vitest-{idx}.json")
            log(f"test server ({len(routed['server'])} file(s))")
            rc = run_cmd(
                ["pnpm", "exec", "vitest", "run", "--reporter=default", "--reporter=json", f"--outputFile.json={jpath}", *routed["server"], *extra],
                REPO_ROOT,
            )
            records.append({"bucket": "server", "dir": ".", "exit_code": rc, "json_path": jpath, "files": routed["server"]})
            if rc != 0:
                overall_status = rc

        if routed["workspace"]:
            idx += 1
            jpath = str(work_tmp / f"vitest-{idx}.json")
            log(f"test workspaces ({len(routed['workspace'])} file(s))")
            rc = run_cmd(
                ["pnpm", "exec", "vitest", "run", "--reporter=default", "--reporter=json", f"--outputFile.json={jpath}", *routed["workspace"], *extra],
                REPO_ROOT,
                {"VITEST_MAX_WORKERS": max_workers},
            )
            records.append({"bucket": "workspace", "dir": ".", "exit_code": rc, "json_path": jpath, "files": routed["workspace"]})
            if rc != 0:
                overall_status = rc

        if routed["runner_pkg"]:
            rel_files = [f[len("packages/paperclip-runner/"):] for f in routed["runner_pkg"]]
            idx += 1
            jpath = str(work_tmp / f"vitest-{idx}.json")
            log(f"test packages/paperclip-runner ({len(routed['runner_pkg'])} file(s))")
            rc = run_cmd(
                ["pnpm", "--dir", "packages/paperclip-runner", "exec", "vitest", "run", "--reporter=default", "--reporter=json", f"--outputFile.json={jpath}", *rel_files, *extra],
                REPO_ROOT,
                {"VITEST_MAX_WORKERS": max_workers},
            )
            records.append({"bucket": "paperclip-runner", "dir": "packages/paperclip-runner", "exit_code": rc, "json_path": jpath, "files": routed["runner_pkg"]})
            if rc != 0:
                overall_status = rc

        if routed["runner_e2e"]:
            idx += 1
            jpath = str(work_tmp / f"vitest-{idx}.json")
            log(f"test runner-e2e ({len(routed['runner_e2e'])} file(s))")
            rc = run_cmd(
                ["pnpm", "exec", "vitest", "run", "--config", "tests/runner-e2e/vitest.config.ts", "--reporter=default", "--reporter=json", f"--outputFile.json={jpath}", *routed["runner_e2e"], *extra],
                REPO_ROOT,
                {"VITEST_MAX_WORKERS": max_workers},
            )
            records.append({"bucket": "runner-e2e", "dir": ".", "exit_code": rc, "json_path": jpath, "files": routed["runner_e2e"]})
            if rc != 0:
                overall_status = rc

        if routed["runner_e2e_node"]:
            log(f"test runner-e2e node ({len(routed['runner_e2e_node'])} file(s))")
            for nf in routed["runner_e2e_node"]:
                rc = run_cmd(["node", "scripts/ci-profile/node-test.mjs", nf], REPO_ROOT)
                records.append({"bucket": "runner-e2e-node", "dir": ".", "exit_code": rc, "json_path": "", "files": [nf]})
                if rc != 0:
                    overall_status = rc

        if routed["root_node"]:
            log(f"test root node ({len(routed['root_node'])} file(s))")
            for nf in routed["root_node"]:
                rc = run_cmd(["node", "scripts/ci-profile/node-test.mjs", nf], REPO_ROOT)
                records.append({"bucket": "root-node", "dir": ".", "exit_code": rc, "json_path": "", "files": [nf]})
                if rc != 0:
                    overall_status = rc

        if routed["script_node"]:
            log(f"test scripts node ({len(routed['script_node'])} file(s))")
            for nf in routed["script_node"]:
                rc = run_cmd(["node", "scripts/ci-profile/node-test.mjs", nf], REPO_ROOT)
                records.append({"bucket": "scripts-node", "dir": ".", "exit_code": rc, "json_path": "", "files": [nf]})
                if rc != 0:
                    overall_status = rc

        for sdir in sorted(routed["standalone"]):
            sfiles = sorted(routed["standalone"][sdir])
            rel_files = [f[len(sdir) + 1:] for f in sfiles]
            rc_inst = ensure_standalone_installed(sdir, REPO_ROOT)
            if rc_inst != 0:
                records.append({"bucket": f"standalone:{sdir}", "dir": sdir, "exit_code": rc_inst, "json_path": "", "files": sfiles})
                overall_status = rc_inst
                continue
            idx += 1
            jpath = str(work_tmp / f"vitest-{idx}.json")
            log(f"test {sdir} ({len(sfiles)} file(s))")
            rc = run_cmd(
                ["pnpm", "--dir", sdir, "exec", "vitest", "run", "--reporter=default", "--reporter=json", f"--outputFile.json={jpath}", *rel_files, *extra],
                REPO_ROOT,
                {"VITEST_MAX_WORKERS": max_workers},
            )
            records.append({"bucket": f"standalone:{sdir}", "dir": sdir, "exit_code": rc, "json_path": jpath, "files": sfiles})
            if rc != 0:
                overall_status = rc

        failed_list, _ = aggregate_vitest_reports(records, merged_json, out_failed, repo_root=REPO_ROOT)
    finally:
        shutil.rmtree(work_tmp, ignore_errors=True)

    return 1 if (overall_status != 0 or failed_list) else 0


def cmd_stamp_pass(argv):
    if not argv:
        print("usage: dev_loop.py stamp-pass CACHE_DIR [--dirty]", file=sys.stderr)
        return 2
    cache_dir = pathlib.Path(argv[0])
    dirty = "--dirty" in argv[1:]
    cache_dir.mkdir(parents=True, exist_ok=True)
    stamp_file = cache_dir / "pr-check.passed"
    if dirty:
        stamp_file.unlink(missing_ok=True)
        log("pr-check passed, but working tree is dirty — commit changes and re-run .xlab/dev.sh pr-check to stamp HEAD for pre-push")
        return 0
    sha = git_lines(REPO_ROOT, "rev-parse", "HEAD")[0]
    ts = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    stamp_file.write_text(f"{sha} {ts}\n", encoding="utf-8")
    log(f"pr-check passed and stamped HEAD {sha[:12]} at {ts} (.xlab/.cache/pr-check.passed)")
    return 0


def main(argv):
    if not argv:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    sub, rest = argv[0], argv[1:]
    handlers = {
        "plan": cmd_plan,
        "plan-field": cmd_plan_field,
        "run-typecheck": cmd_run_typecheck,
        "run-builds": cmd_run_builds,
        "run-tests": cmd_run_tests,
        "stamp-pass": cmd_stamp_pass,
    }
    fn = handlers.get(sub)
    if fn is None:
        print(f"dev_loop.py: unknown subcommand '{sub}'", file=sys.stderr)
        return 2
    return fn(rest)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

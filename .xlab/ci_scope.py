#!/usr/bin/env python3
"""Change-scoped PR CI planner for .xlab/ci.sh (CI_TEST_SCOPE=changed).

    ci_scope.py plan BASE_REF [--tests-file PATH]
    ci_scope.py server-fast-build-cmd
    ci_scope.py xlab-scripts-needed BASE_REF   (exit 0: run the .xlab tests)

Reads pnpm-workspace.yaml and every workspace package.json to build the
workspace dependency graph, then classifies the paths changed between BASE_REF
and HEAD into one of three modes:

  skip    Only non-code, documentation, fork-CI metadata, container/skill
          assets, or standalone scripts/test harnesses changed and no test
          files were selected: skip pnpm install, typecheck, build and vitest
          after running .xlab unit tests and validating ci-test-map.txt.
  scoped  Only specific workspace packages, workspace-specific build scripts,
          excluded standalone packages, or test/script paths with selected
          tests changed: typecheck and build only the changed packages and
          their transitive workspace dependents. Skip the cold Rust
          compilation of packages/paperclip-runner unless that package (or a
          runner-binary test) is affected.
  full    Root configuration, lockfile, patches, shared install/typecheck/
          vitest scripts, toolchain pins (.xlab/flake.*), root Dockerfile, or
          unrecognized paths changed: run the full workspace typecheck and
          build.

Stdlib only. Prints JSON to stdout and a short summary to stderr.
"""

import fnmatch
import functools
import json
import pathlib
import re
import subprocess
import sys

HERE = pathlib.Path(__file__).resolve().parent
REPO_ROOT = HERE.parent

SERVER_PACKAGE = "@paperclipai/server"
RUNNER_PACKAGE = "@paperclipai/paperclip-runner"
PLUGIN_SDK_PACKAGE = "@paperclipai/plugin-sdk"
CLI_PACKAGE = "paperclipai"
UI_PACKAGE = "@paperclipai/ui"

SERVER_PREPARE_RUNNER_PREFIX = "pnpm run prepare:runner-vendor && "
SERVER_TYPECHECK_PREP_PREFIX = (
    "pnpm --filter @paperclipai/paperclip-runner run build:typescript && "
    "pnpm --filter @paperclipai/plugin-sdk ensure-build-deps && "
)

# Top-level directories whose contents never affect Node/TS/Rust workspace
# typecheck or build steps.
# - .xlab/flake.nix and .xlab/flake.lock are handled separately as full-scope
#   toolchain inputs.
# - docker/ holds container Dockerfiles, compose/quadlet manifests, and image
#   smoke scripts; root Dockerfile and .dockerignore stay outside docker/ and
#   still trigger full scope.
# - skills/ holds runtime markdown skills and standalone helper scripts read
#   from disk at runtime (and copied into packages only during release.sh); no
#   workspace typecheck or build reads skills/ (packages/skills-catalog/ is a
#   workspace package and scopes normally. Mapped skill docs run the Node
#   capability checks without compiling Rust). Any tests edited alongside docker/ or
#   skills/ still run in scoped mode.
# - announcements/ is deliberately absent: ui/src/lib/announcement-preview.ts
#   imports an asset from it with ?raw, so changes there fall through to the
#   full-scope fallback.
NON_CODE_PREFIXES = (
    ".xlab/",
    ".tekton/",
    ".github/",
    ".greptile/",
    ".devin/",
    ".claude/",
    ".codex/",
    ".agents/",
    "docs/",
    "doc/",
    "docker/",
    "skills/",
    "screenshots/",
    "report/",
)

# Top-level files (no '/') that never affect code builds or tests.
NON_CODE_ROOT_FILES = frozenset({
    "OWNERS",
    "LICENSE",
    ".mailmap",
    ".gitattributes",
    ".gitignore",
    ".env.example",
    ".env.runner-e2e.example",
})

# Shared scripts under scripts/ that participate in install/workspace linking,
# workspace-wide typecheck/build, or root Vitest/node:test execution. Changes
# here can affect every package or test run, so they remain full-scope.
FULL_SCOPE_SCRIPTS = frozenset({
    # Install, workspace symlinks, and plugin SDK build prep
    "scripts/link-plugin-dev-sdk.mjs",
    "scripts/ensure-workspace-package-links.mjs",
    "scripts/ensure-workspace-package-links.ts",
    "scripts/ensure-plugin-build-deps.mjs",
    # Shared TypeScript / typecheck / build-gap infrastructure
    "scripts/run-tsc.mjs",
    "scripts/typecheck-low-memory.mjs",
    "scripts/typecheck-test-programs.mjs",
    "scripts/typecheck-test-projects.mjs",
    "scripts/ci-typecheck-lane.mjs",
    "scripts/run-typecheck-build-gaps.mjs",
    # Root Vitest config, reporters, shard runner, and node:test runner
    "scripts/run-vitest-stable.mjs",
    "scripts/general-server-shard.mjs",
    "scripts/ci/nightly-only-suites.mjs",
    "scripts/ci/nightly-only-suites.json",
    "scripts/ci/run-selected-vitest.mjs",
    "scripts/ci/vitest-retry.mjs",
    "scripts/ci/stalled-file-reporter.mjs",
    "scripts/ci/retry-reporter.mjs",
    "scripts/ci/oversized-test-files.mjs",
    "scripts/ci/test-timing-reporter.mjs",
    "scripts/ci/vitest-shared-postgres.mjs",
    "scripts/ci/vitest-workers.mjs",
    "scripts/ci/workspaces-b-shard.mjs",
    "scripts/ci/test-selection-manifest.mjs",
    "scripts/ci-profile/node-test.mjs",
    "scripts/ci-profile/vitest-reporter.mjs",
    "scripts/ci-profile/node-reporter.mjs",
    "scripts/ci-profile/record.mjs",
})

# Toolchain pins, root manifests/configs, and shared scripts that still require
# full verification.
FULL_SCOPE_EXACT = frozenset({
    ".xlab/flake.nix",
    ".xlab/flake.lock",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    "tsconfig.base.json",
    "vitest.config.ts",
    "turbo.json",
    ".npmrc",
    ".nvmrc",
}) | FULL_SCOPE_SCRIPTS

# Fork-CI files that decide how dependencies install (niks3 pnpm store
# restore, offline install, postinstall runner). A change to one runs the
# install on the PR, with no workspace typechecked, built or tested, instead
# of fast-skipping like the rest of .xlab/ (APP-3537).
INSTALL_SCOPE_EXACT = frozenset({
    ".xlab/pnpm_install.sh",
    ".xlab/pnpm_cache.sh",
    ".xlab/pnpm_cache_stream.py",
    ".xlab/pnpm-deps.json",
    ".xlab/postinstall_fast.mjs",
})

FULL_SCOPE_PREFIXES = (
    "patches/",
    "scripts/typecheck-sandbox-providers/",
)

# Scripts under scripts/ invoked by a specific workspace's typecheck or build
# (including their transitive local imports under scripts/).
SCRIPT_WORKSPACE_MAP = {
    "scripts/storybook-catalog.mjs": (UI_PACKAGE,),
    "scripts/storybook-catalog.d.mts": (UI_PACKAGE,),
    "scripts/storybook-feature-index.mjs": (UI_PACKAGE,),
    "scripts/check-maps.mjs": (UI_PACKAGE,),
    "scripts/feature-map.mjs": (UI_PACKAGE,),
    "scripts/feature-map.d.mts": (UI_PACKAGE,),
    "scripts/storybook-agent-avatar-assets.mjs": (UI_PACKAGE,),
    "scripts/storybook-agent-avatar-assets.d.mts": (UI_PACKAGE,),
    "scripts/storybook-button-usage.mjs": (UI_PACKAGE,),
    "scripts/generate-ui-package-json.mjs": (UI_PACKAGE,),
    "scripts/cli-bundled-npm-dependencies.mjs": (CLI_PACKAGE,),
}

# Implicit cross-workspace edges not declared in package.json dependencies
# (cli/tsconfig.json includes create-paperclip-plugin/src; cli/esbuild.config.mjs
# bundles hermes-gateway).
IMPLICIT_REVERSE_DEPS = {
    "@paperclipai/create-paperclip-plugin": (CLI_PACKAGE,),
    "@paperclipai/adapter-hermes-gateway": (CLI_PACKAGE,),
}

# UI paths imported directly by server tests (mirrors turbo.json //#ci:server).
UI_SHARED_WITH_SERVER_PREFIXES = (
    "ui/src/lib/",
    "ui/src/api/",
    "ui/src/types/",
)
UI_SHARED_WITH_SERVER_FILES = frozenset({
    "ui/src/index.css",
    "ui/src/bootstrapSetup.ts",
    "ui/src/pages/CompanyExport.tsx",
    "ui/src/components/MarkdownBody.tsx",
})

# Test path patterns that require the compiled native paperclip-runnerd binary.
RUNNER_BINARY_TEST_RE = re.compile(
    r"(^packages/paperclip-runner/|prepare-runner-vendor|runner-binary|dev-runner-native-binary|runnerd"
    r"|/runner-api\.integration\.test\.ts$)"
)


# Paths outside .xlab/ and .tekton/ that the .xlab unit tests read from the
# real checkout, so a change there can break them (APP-8312): every workspace
# manifest feeds discover_workspaces(), which test_ci_scope.py plans against.
# Any other path the .xlab sources name literally (scripts in
# SCRIPT_WORKSPACE_MAP, server/package.json, the runner's capability contract,
# ...) counts too; see xlab_scripts_needed().
XLAB_SCRIPTS_PREFIXES = (".xlab/", ".tekton/")
XLAB_SCRIPTS_EXACT = frozenset({"server/package.json"})


# A path as the .xlab sources write one: in quotes, after a space, in a glob.
_PATH_TOKEN_RE = re.compile(r"[A-Za-z0-9_.@+/-]+")


@functools.lru_cache(maxsize=None)
def _xlab_source_paths(xlab_dir=str(HERE)):
    """Every path-like token (containing '/') in .xlab/*.py and .xlab/*.sh."""
    tokens = set()
    for pattern in ("*.py", "*.sh"):
        for path in sorted(pathlib.Path(xlab_dir).glob(pattern)):
            try:
                text = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            for token in _PATH_TOKEN_RE.findall(text):
                if "/" in token:
                    tokens.add(token)
                    tokens.add(token.rstrip("."))
    return frozenset(tokens)


def xlab_scripts_needed(changed_paths, xlab_dir=HERE):
    """Return the first changed path that makes the .xlab unit tests run, or None.

    CI_TEST_SCOPE=changed runs `.xlab/run_xlab_tests.py` only when the change
    touches .xlab/ or .tekton/, a full-scope path (root manifests, lockfile,
    patches/, shared scripts), a package.json, or a file the .xlab sources name
    literally. Otherwise the tests cannot see the change and the 77-110 s they
    took on every pull request buys nothing.
    """
    paths = [p for p in changed_paths if p]
    for path in paths:
        if (
            path.startswith(XLAB_SCRIPTS_PREFIXES)
            or path.startswith(FULL_SCOPE_PREFIXES)
            or path in FULL_SCOPE_EXACT
            or path in XLAB_SCRIPTS_EXACT
            or path == "package.json"
            or path.endswith("/package.json")
        ):
            return path
    named = _xlab_source_paths(str(xlab_dir))
    for path in paths:
        if path in named:
            return path
    return None


# A test that builds paperclip-runnerd itself (`execFileSync("cargo", ...)`),
# directly or through a file it imports with a relative `from "./..."`, needs
# cargo on PATH although the change leaves the runner alone: dot-runner.test.ts,
# plugin-runner-probe.test.ts, the native-runtime integration suites
# (APP-8312). .tekton/pull-request.yaml's devshell_calls_cargo() applies the
# same two patterns with grep and sed.
CARGO_CALL_RE = re.compile(r"""\(\s*["'`]cargo["'`]\s*[,)]""")
RELATIVE_FROM_RE = re.compile(r"""from\s*["'](\.\.?/[^"']*)["']""")
JS_SOURCE_SUFFIXES = (".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs")


def calls_cargo(path, repo_root=REPO_ROOT):
    """True if the JS/TS file at path, or a relative import of it, runs cargo."""
    if not path.endswith(JS_SOURCE_SUFFIXES):
        return False
    root = pathlib.Path(repo_root)

    def read(rel):
        try:
            return (root / rel).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError, ValueError):
            return None

    text = read(path)
    if text is None:
        return False
    if CARGO_CALL_RE.search(text):
        return True
    directory = path.rsplit("/", 1)[0] if "/" in path else "."
    for spec in RELATIVE_FROM_RE.findall(text):
        stem = spec[:-3] if spec.endswith(".js") else spec
        for candidate in (spec, f"{stem}.ts", f"{stem}.tsx", f"{spec}.ts"):
            imported = read(f"{directory}/{candidate}")
            if imported is not None and CARGO_CALL_RE.search(imported):
                return True
    return False


def is_non_code_path(path):
    """True if path cannot affect Node/TypeScript/Rust builds or tests."""
    if path in FULL_SCOPE_EXACT or path in INSTALL_SCOPE_EXACT:
        return False
    if path.startswith(NON_CODE_PREFIXES):
        return True
    if "/" not in path and (path in NON_CODE_ROOT_FILES or path.endswith(".md")):
        return True
    return False


def parse_workspace_patterns(yaml_text):
    """Return the list of patterns under `packages:` in pnpm-workspace.yaml."""
    patterns = []
    in_packages = False
    for raw in yaml_text.splitlines():
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        if not raw[0].isspace():
            in_packages = line.strip() == "packages:"
            continue
        if not in_packages:
            continue
        stripped = line.strip()
        if stripped.startswith("- "):
            value = stripped[2:].strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1]
            patterns.append(value.rstrip("/"))
    return patterns


def _match_workspace_glob(rel_posix, pattern):
    """Match a directory path against a pnpm-workspace.yaml glob pattern."""
    if pattern.endswith("/**"):
        prefix = pattern[:-3].rstrip("/")
        return rel_posix == prefix or rel_posix.startswith(prefix + "/")
    return fnmatch.fnmatchcase(rel_posix, pattern)


def discover_workspaces(repo_root=REPO_ROOT):
    """Return {pkg_name: {dir, deps, has_typecheck, has_build}} for workspace packages."""
    repo_root = pathlib.Path(repo_root)
    ws_yaml = repo_root / "pnpm-workspace.yaml"
    patterns = parse_workspace_patterns(ws_yaml.read_text(encoding="utf-8"))
    includes = [p for p in patterns if not p.startswith("!")]
    excludes = [p[1:] for p in patterns if p.startswith("!")]

    candidate_dirs = set()
    for pat in includes:
        if "*" in pat or "?" in pat:
            for match in repo_root.glob(pat):
                if match.is_dir() and (match / "package.json").is_file():
                    candidate_dirs.add(match.relative_to(repo_root).as_posix())
        else:
            match = repo_root / pat
            if match.is_dir() and (match / "package.json").is_file():
                candidate_dirs.add(match.relative_to(repo_root).as_posix())

    workspace_dirs = sorted(
        d for d in candidate_dirs
        if not any(_match_workspace_glob(d, ex) for ex in excludes)
    )

    packages = {}
    for rel_dir in workspace_dirs:
        manifest = json.loads((repo_root / rel_dir / "package.json").read_text(encoding="utf-8"))
        name = manifest.get("name")
        if not name:
            continue
        deps = set()
        for section in ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies"):
            for dep_name, version in (manifest.get(section) or {}).items():
                if isinstance(version, str) and version.startswith("workspace:"):
                    deps.add(dep_name)
        scripts = manifest.get("scripts") or {}
        packages[name] = {
            "dir": rel_dir,
            "deps": sorted(deps),
            "has_typecheck": "typecheck" in scripts,
            "has_build": "build" in scripts,
        }
    return packages


def reverse_closure(seeds, packages):
    """All workspace packages in seeds plus their transitive reverse dependents."""
    rdeps = {name: set() for name in packages}
    for name, info in packages.items():
        for dep in info["deps"]:
            if dep in rdeps:
                rdeps[dep].add(name)
    for src, extra_consumers in IMPLICIT_REVERSE_DEPS.items():
        if src in rdeps:
            for consumer in extra_consumers:
                if consumer in packages:
                    rdeps[src].add(consumer)

    visited = set()
    stack = [s for s in seeds if s in packages]
    while stack:
        current = stack.pop()
        if current in visited:
            continue
        visited.add(current)
        for dependent in rdeps.get(current, ()):
            if dependent not in visited:
                stack.append(dependent)
    return sorted(visited)


def forward_closure(seeds, packages):
    """All workspace packages in seeds plus their transitive workspace dependencies."""
    visited = set()
    stack = [s for s in seeds if s in packages]
    while stack:
        current = stack.pop()
        if current in visited:
            continue
        visited.add(current)
        for dep in packages[current]["deps"]:
            if dep in packages and dep not in visited:
                stack.append(dep)
    return sorted(visited)


def _find_standalone_package_dir(path, workspace_dirs, repo_root):
    """Return the nearest parent directory containing a package.json excluded from the workspace."""
    parts = pathlib.PurePosixPath(path).parts
    # Walk from deepest directory containing path up to top-level.
    for depth in range(len(parts) - 1, 0, -1):
        candidate = "/".join(parts[:depth])
        if candidate in workspace_dirs:
            return None
        if (repo_root / candidate / "package.json").is_file():
            return candidate
    return None


def _owner_workspace(path, dir_to_name):
    """Longest matching workspace directory owning path, or None."""
    best_dir = ""
    best_name = None
    for rel_dir, name in dir_to_name.items():
        if path == rel_dir or path.startswith(rel_dir + "/"):
            if len(rel_dir) > len(best_dir):
                best_dir = rel_dir
                best_name = name
    return best_name


def plan_scope(changed_paths, packages, selected_tests=(), repo_root=REPO_ROOT):
    """Compute the PR CI execution plan for changed_paths."""
    repo_root = pathlib.Path(repo_root)
    selected_tests = sorted(set(t for t in selected_tests if t))
    dir_to_name = {info["dir"]: name for name, info in packages.items()}
    workspace_dirs = set(dir_to_name)

    code_paths = [p for p in changed_paths if not is_non_code_path(p)]
    if not code_paths and not selected_tests:
        return {
            "mode": "skip",
            "reason": "only non-code, docs or fork-CI paths changed",
            "run_install": False,
            "affected_packages": [],
            "typecheck_packages": [],
            "build_packages": [],
            "standalone_dirs": [],
            "needs_plugin_sdk_deps": False,
            "needs_runner_ts_deps": False,
            "needs_runner_rust": False,
            "needs_cargo": False,
        }

    direct_packages = set()
    standalone_dirs = set()
    full_triggers = []
    install_paths = []

    for path in code_paths:
        if path in INSTALL_SCOPE_EXACT:
            install_paths.append(path)
            continue

        if path in FULL_SCOPE_EXACT or path.startswith(FULL_SCOPE_PREFIXES):
            full_triggers.append(path)
            continue

        owner = _owner_workspace(path, dir_to_name)
        if owner is not None:
            direct_packages.add(owner)
            if owner == UI_PACKAGE and (
                path in UI_SHARED_WITH_SERVER_FILES
                or path.startswith(UI_SHARED_WITH_SERVER_PREFIXES)
            ):
                if SERVER_PACKAGE in packages:
                    direct_packages.add(SERVER_PACKAGE)
            continue

        script_owners = SCRIPT_WORKSPACE_MAP.get(path)
        if script_owners is not None:
            for owner in script_owners:
                if owner in packages:
                    direct_packages.add(owner)
            continue

        standalone = _find_standalone_package_dir(path, workspace_dirs, repo_root)
        if standalone is not None:
            standalone_dirs.add(standalone)
            continue

        if path.startswith(("tests/", "scripts/")):
            # Standalone scripts (scripts/__tests__/*, scripts/ci/* selection
            # tools, worktree/smoke/release scripts) and test-only harnesses
            # (e.g. tests/runner-e2e/*) run only their own selected tests
            # without triggering workspace typechecks or builds.
            continue

        full_triggers.append(path)

    if full_triggers:
        sample = ", ".join(sorted(full_triggers)[:3])
        if len(full_triggers) > 3:
            sample += f" (+{len(full_triggers) - 3} more)"
        all_names = sorted(packages)
        return {
            "mode": "full",
            "reason": f"global or shared path changed: {sample}",
            "run_install": True,
            "affected_packages": all_names,
            "typecheck_packages": [n for n in all_names if packages[n]["has_typecheck"]],
            "build_packages": [n for n in all_names if packages[n]["has_build"]],
            "standalone_dirs": sorted(standalone_dirs),
            "needs_plugin_sdk_deps": True,
            "needs_runner_ts_deps": True,
            "needs_runner_rust": True,
            "needs_cargo": True,
        }

    if not direct_packages and not standalone_dirs and not selected_tests and not install_paths:
        return {
            "mode": "skip",
            "reason": "only standalone scripts or test harnesses changed with no selected tests",
            "run_install": False,
            "affected_packages": [],
            "typecheck_packages": [],
            "build_packages": [],
            "standalone_dirs": [],
            "needs_plugin_sdk_deps": False,
            "needs_runner_ts_deps": False,
            "needs_runner_rust": False,
            "needs_cargo": False,
        }

    affected = reverse_closure(direct_packages, packages)
    deps_needed = set(forward_closure(affected, packages))

    # Standalone plugin packages depend on @paperclipai/plugin-sdk dist/.
    needs_plugin_sdk_deps = bool(standalone_dirs) or (PLUGIN_SDK_PACKAGE in deps_needed)
    needs_runner_ts_deps = RUNNER_PACKAGE in deps_needed
    needs_runner_rust = (
        RUNNER_PACKAGE in affected
        or any(
            RUNNER_BINARY_TEST_RE.search(t)
            for t in selected_tests
            if t != "packages/paperclip-runner/test/capability-contract.test.mjs"
        )
    )

    reason_parts = []
    if direct_packages:
        reason_parts.append(f"changed workspaces: {', '.join(sorted(direct_packages))}")
    if standalone_dirs:
        reason_parts.append(f"standalone packages: {', '.join(sorted(standalone_dirs))}")
    if install_paths:
        reason_parts.append(f"install path changed: {', '.join(sorted(install_paths))}")
    if not reason_parts:
        reason_parts.append("test-only paths changed")

    return {
        "mode": "scoped",
        "reason": "; ".join(reason_parts),
        "run_install": True,
        "affected_packages": affected,
        "typecheck_packages": [n for n in affected if packages[n]["has_typecheck"]],
        "build_packages": [n for n in affected if packages[n]["has_build"]],
        "standalone_dirs": sorted(standalone_dirs),
        "needs_plugin_sdk_deps": needs_plugin_sdk_deps,
        "needs_runner_ts_deps": needs_runner_ts_deps,
        "needs_runner_rust": needs_runner_rust,
        # The toolchain test-affected must run in: the runner build, or a
        # selected test that runs cargo itself.
        "needs_cargo": needs_runner_rust or any(calls_cargo(test, repo_root) for test in selected_tests),
    }


def server_fast_build_command(server_package_json=None):
    """Return server's build script without prepare:runner-vendor, or None.

    When packages/paperclip-runner is untouched and its TypeScript dist/ was
    already built, skipping prepare:runner-vendor avoids a cold multi-minute
    `cargo build --release` of paperclip-runnerd while still running
    verify-runner-vendor-dependencies.mjs, tsc emit, asset copies, copilot
    asset verification and write-build-stamp.mjs. Returns None if upstream
    changes server/package.json's build prefix so callers fall back cleanly.
    """
    path = pathlib.Path(server_package_json) if server_package_json else (REPO_ROOT / "server" / "package.json")
    manifest = json.loads(path.read_text(encoding="utf-8"))
    build_cmd = (manifest.get("scripts") or {}).get("build", "")
    if build_cmd.startswith(SERVER_PREPARE_RUNNER_PREFIX):
        return build_cmd[len(SERVER_PREPARE_RUNNER_PREFIX):]
    return None


def server_fast_typecheck_command(server_package_json=None):
    """Return server's typecheck script without runner/plugin-sdk prep, or None.

    When pr-check or ci.sh has just built @paperclipai/plugin-sdk build deps
    and @paperclipai/paperclip-runner TypeScript dist, stripping that prefix
    avoids running build:typescript a second time (~18 s) while still running
    `node scripts/typecheck-layers.mjs`. Returns None if upstream changes
    server/package.json's typecheck prefix so callers fall back cleanly.
    """
    path = pathlib.Path(server_package_json) if server_package_json else (REPO_ROOT / "server" / "package.json")
    manifest = json.loads(path.read_text(encoding="utf-8"))
    tc_cmd = (manifest.get("scripts") or {}).get("typecheck", "")
    if tc_cmd.startswith(SERVER_TYPECHECK_PREP_PREFIX):
        return tc_cmd[len(SERVER_TYPECHECK_PREP_PREFIX):]
    return None


def git_lines(*args):
    result = subprocess.run(["git", *args], check=True, capture_output=True, text=True)
    return [line for line in result.stdout.splitlines() if line]


def main(argv):
    if len(argv) >= 2 and argv[1] == "server-fast-build-cmd":
        cmd = server_fast_build_command()
        if not cmd:
            return 1
        print(cmd)
        return 0

    if len(argv) >= 2 and argv[1] == "server-fast-typecheck-cmd":
        cmd = server_fast_typecheck_command()
        if not cmd:
            return 1
        print(cmd)
        return 0

    if len(argv) == 3 and argv[1] == "xlab-scripts-needed":
        # Exit 0: run the .xlab unit tests; 1: skip them. Anything else (a git
        # error, an exception) is treated by ci.sh as "run them".
        base_ref = argv[2]
        try:
            diff_base = git_lines("merge-base", base_ref, "HEAD")[0]
        except (subprocess.CalledProcessError, IndexError):
            diff_base = base_ref
        changed = git_lines("diff", "--name-only", "--no-renames", diff_base, "HEAD")
        trigger = xlab_scripts_needed(changed)
        if trigger is None:
            print(f"::: xlab-scripts skipped: none of the {len(changed)} changed paths touch .xlab/, .tekton/ or a file the .xlab tests read", file=sys.stderr)
            return 1
        print(f"::: xlab-scripts needed: {trigger} changed", file=sys.stderr)
        return 0

    if len(argv) < 3 or argv[1] != "plan":
        print(__doc__.strip(), file=sys.stderr)
        return 2

    base_ref = argv[2]
    tests_file = None
    i = 3
    while i < len(argv):
        if argv[i] == "--tests-file" and i + 1 < len(argv):
            tests_file = argv[i + 1]
            i += 2
        else:
            print(f"unknown argument: {argv[i]}", file=sys.stderr)
            return 2

    changed = git_lines("diff", "--name-only", "--no-renames", base_ref, "HEAD")
    selected_tests = []
    if tests_file:
        text = pathlib.Path(tests_file).read_text(encoding="utf-8")
        selected_tests = [line.strip() for line in text.splitlines() if line.strip()]

    packages = discover_workspaces(REPO_ROOT)
    plan = plan_scope(changed, packages, selected_tests=selected_tests, repo_root=REPO_ROOT)

    print(
        f"::: ci-scope: mode={plan['mode']} ({plan['reason']}); "
        f"typecheck={len(plan['typecheck_packages'])}/{len(packages)} "
        f"build={len(plan['build_packages'])}/{len(packages)} "
        f"standalone={len(plan['standalone_dirs'])} "
        f"runner_rust={'yes' if plan['needs_runner_rust'] else 'no'} "
        f"cargo={'yes' if plan['needs_cargo'] else 'no'}",
        file=sys.stderr,
    )
    print(json.dumps(plan))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

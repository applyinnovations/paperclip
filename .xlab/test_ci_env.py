"""Regression tests for .xlab/ci.sh test-environment hygiene (APP-1694)."""

import json
import os
import pathlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import gitfixture  # noqa: E402
import xlab_test_git

CI_SH = HERE / "ci.sh"

STRIPPED_TEST_ENV_VARS = (
    "name",
    "outputs",
    "IN_NIX_SHELL",
    "NIX_BUILD_CORES",
    "XLAB_DEV_SHELL",
    "CI_TEST_SCOPE",
    "CI_TEST_LANE",
    "CI_TEST_SHARD_TOTAL",
    "CI_TEST_SHARD_INDEX",
    "CI_WORKSPACE_CONCURRENCY",
    "CI_BASE_REF",
)


class CiEnvHygieneTests(unittest.TestCase):
    def test_ci_sh_never_assigns_shell_variable_named_name(self):
        """nix develop exports name=nix-shell-env; a local or global `name=`
        stays exported and leaks into child commands (APP-1694)."""
        text = CI_SH.read_text(encoding="utf-8")
        offenders = []
        for lineno, line in enumerate(text.splitlines(), 1):
            stripped = line.lstrip()
            if stripped.startswith("#"):
                continue
            if re.search(r"(?:^|[;\s])(?:local\s+)?name=", stripped):
                offenders.append(f"line {lineno}: {line}")
        self.assertEqual(
            offenders,
            [],
            "ci.sh must not assign `name=` (exported by nix develop):\n"
            + "\n".join(offenders),
        )

    def test_ci_sh_strips_nix_and_ci_vars_in_test_environment(self):
        real_git = xlab_test_git.real_git()
        with tempfile.TemporaryDirectory() as tmpdir:
            base = pathlib.Path(tmpdir)
            repo = base / "repo"
            xlab = repo / ".xlab"
            stub_bin = base / "bin"
            env_dump = base / "vitest-env.json"
            install_name_dump = base / "install-name.txt"
            xlab.mkdir(parents=True)
            stub_bin.mkdir()

            git_env = gitfixture.git_env(os.environ)
            subprocess.run([real_git, "init", "--quiet", "-b", "xlab", str(repo)], check=True, env=git_env)
            for fname in ("ci.sh", "ci_scope.py", "ci_test_map.py", "ci_failure_digest.py", "pnpm_install.sh"):
                shutil.copy2(HERE / fname, xlab / fname)
            (xlab / "ci-test-map.txt").write_text("", encoding="utf-8")
            (xlab / "test_ok.py").write_text(
                "import unittest\nclass Ok(unittest.TestCase):\n    def test_ok(self): pass\n",
                encoding="utf-8",
            )
            (repo / "pnpm-workspace.yaml").write_text(
                "packages:\n  - 'server'\n",
                encoding="utf-8",
            )
            (repo / "package.json").write_text('{"name":"root"}\n', encoding="utf-8")
            (repo / "server" / "src" / "__tests__").mkdir(parents=True)
            (repo / "server" / "package.json").write_text(
                json.dumps(
                    {
                        "name": "@paperclipai/server",
                        "scripts": {"typecheck": "true", "build": "true"},
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            test_file = repo / "server" / "src" / "__tests__" / "sample.test.ts"
            test_file.write_text("// baseline\n", encoding="utf-8")

            subprocess.run([real_git, "-C", str(repo), "add", "."], check=True, env=git_env)
            subprocess.run([real_git, "-C", str(repo), "commit", "--quiet", "-m", "base"], check=True, env=git_env)
            subprocess.run([real_git, "-C", str(repo), "branch", "ci-base"], check=True, env=git_env)

            test_file.write_text("// changed\n", encoding="utf-8")
            subprocess.run([real_git, "-C", str(repo), "add", "."], check=True, env=git_env)
            subprocess.run([real_git, "-C", str(repo), "commit", "--quiet", "-m", "change test"], check=True, env=git_env)

            # Offline git wrapper: skip external upstream tag fetch while delegating all other git commands.
            git_stub = stub_bin / "git"
            git_stub.write_text(
                f"#!/usr/bin/env bash\n"
                f"if [ \"${{1:-}}\" = fetch ]; then exit 0; fi\n"
                f"exec {real_git!r} \"$@\"\n",
                encoding="utf-8",
            )
            git_stub.chmod(git_stub.stat().st_mode | stat.S_IEXEC)

            pnpm_stub = stub_bin / "pnpm"
            pnpm_stub.write_text(
                f"""#!/usr/bin/env bash
set -euo pipefail
if [ "${{1:-}}" = "install" ]; then
  printf '%s' "${{name:-}}" > {str(install_name_dump)!r}
  exit 0
fi
if [ "${{1:-}}" = "m" ] && [ "${{2:-}}" = "ls" ]; then
  printf '[{{"path":"{repo}/server"}}]\\n'
  exit 0
fi
if [ "${{1:-}}" = "exec" ] && [ "${{2:-}}" = "vitest" ]; then
  python3 -c 'import json, os, sys; open(sys.argv[1], "w").write(json.dumps(dict(os.environ)))' {str(env_dump)!r}
  exit 0
fi
exit 0
""",
                encoding="utf-8",
            )
            pnpm_stub.chmod(pnpm_stub.stat().st_mode | stat.S_IEXEC)

            env = {
                **git_env,
                "PATH": f"{stub_bin}:{os.environ.get('PATH', '')}",
                "CI_TEST_SCOPE": "changed",
                "CI_BASE_REF": "ci-base",
                "CI_TEST_LANE": "2",
                "CI_TEST_SHARD_TOTAL": "1",
                "CI_TEST_SHARD_INDEX": "1",
                "CI_WORKSPACE_CONCURRENCY": "2",
                "CI_PARALLEL_TYPECHECK_AND_TEST": "0",
                "CI_SHM_TMPDIR": "0",
                "XLAB_PNPM_CACHE": "0",
                "name": "nix-shell-env",
                "outputs": "out",
                "IN_NIX_SHELL": "impure",
                "NIX_BUILD_CORES": "24",
                "XLAB_DEV_SHELL": "full",
            }
            env.pop("XLAB_GLIBC", None)

            proc = subprocess.run(
                ["bash", str(repo / ".xlab/ci.sh")],
                cwd=repo,
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(
                proc.returncode,
                0,
                f"ci.sh failed (rc={proc.returncode})\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}",
            )
            # step install must not overwrite the exported Nix `name` variable to "install".
            self.assertEqual(
                install_name_dump.read_text(encoding="utf-8"),
                "nix-shell-env",
            )
            # Vitest run under as_test_user must see none of the Nix/CI variables.
            captured = json.loads(env_dump.read_text(encoding="utf-8"))
            leaked = {k: captured[k] for k in STRIPPED_TEST_ENV_VARS if k in captured}
            self.assertEqual(leaked, {}, f"Test process inherited stripped vars: {leaked}")

    def test_fhs_ci_as_test_user_uses_shared_ci_env_unsets(self):
        text = CI_SH.read_text(encoding="utf-8")
        self.assertIn("local ci_env_unsets=(", text)
        for var in STRIPPED_TEST_ENV_VARS:
            self.assertIn(f"-u {var}", text)
        # Ensure the fhs_ci branch expands ci_env_unsets next to the compiler unsets.
        self.assertRegex(
            text,
            r'as_test_user=\(env -u AR[\s\S]*?"\$\{ci_env_unsets\[@\]\}"',
        )


SERVER_TYPECHECK_PREFIX = (
    "pnpm --filter @paperclipai/paperclip-runner run build:typescript && "
    "pnpm --filter @paperclipai/plugin-sdk ensure-build-deps && "
)
GIB = 1024 ** 3
XLAB_FIXTURE_FILES = (
    "ci.sh", "ci_scope.py", "ci_test_map.py", "ci_failure_digest.py", "pnpm_install.sh", "run_xlab_tests.py",
)


def path_without(binary):
    """os.environ's PATH minus every directory that holds `binary`."""
    dirs = os.environ.get("PATH", "").split(os.pathsep)
    return os.pathsep.join(d for d in dirs if d and not os.path.exists(os.path.join(d, binary)))


class ChangedCiFixture:
    """A throwaway repository with server, plugin-sdk and paperclip-runner
    workspaces, stub pnpm/node/git/nix, and one PR commit on top of ci-base.

    Every pnpm and node call is appended to calls.jsonl with its argv and the
    environment variables the tests below look at.
    """

    WATCHED_ENV = (
        "PAPERCLIP_TYPECHECK_LOW_MEMORY",
        "PAPERCLIP_VITEST_MAX_WORKERS",
        "PAPERCLIP_VITEST_HOOK_TIMEOUT_MS",
        "XLAB_CI_RUST_REEXEC",
        "XLAB_CI_PRECHECKS_DONE",
        "XLAB_CI_MEMORY_LIMIT_BYTES",
    )

    def __init__(self, tmpdir, *, pr_files, xlab_tests=None, pin_stub=True, ci_test_map=""):
        self.base = pathlib.Path(tmpdir)
        self.repo = self.base / "repo"
        self.bin = self.base / "bin"
        self.calls = self.base / "calls.jsonl"
        self.pin_marker = self.base / "pin-called"
        self.real_git = xlab_test_git.real_git()
        xlab = self.repo / ".xlab"
        xlab.mkdir(parents=True)
        self.bin.mkdir()
        self.git_env = gitfixture.git_env(os.environ)

        self._git("init", "--quiet", "-b", "xlab", str(self.repo), cwd=None)
        for fname in XLAB_FIXTURE_FILES:
            shutil.copy2(HERE / fname, xlab / fname)
        (xlab / "ci-test-map.txt").write_text(ci_test_map, encoding="utf-8")
        for module, body in (xlab_tests or {"test_ok.py": "def test_ok(self): pass"}).items():
            (xlab / module).write_text(
                f"import unittest\nclass T(unittest.TestCase):\n    {body}\n", encoding="utf-8"
            )
        if pin_stub:
            pin = xlab / "pnpm_cache.sh"
            pin.write_text(f"#!/bin/sh\necho \"$*\" >> {str(self.pin_marker)!r}\nexit 0\n", encoding="utf-8")
            pin.chmod(0o755)
        (self.repo / "pnpm-workspace.yaml").write_text("packages:\n  - 'server'\n  - 'packages/*'\n", encoding="utf-8")
        (self.repo / "package.json").write_text('{"name":"root"}\n', encoding="utf-8")
        for pkg_dir, pkg_name in (
            ("packages/plugin-sdk", "@paperclipai/plugin-sdk"),
            ("packages/paperclip-runner", "@paperclipai/paperclip-runner"),
        ):
            (self.repo / pkg_dir / "src").mkdir(parents=True)
            (self.repo / pkg_dir / "src" / "index.ts").write_text("export {};\n", encoding="utf-8")
            (self.repo / pkg_dir / "package.json").write_text(
                json.dumps({"name": pkg_name, "scripts": {"typecheck": "true", "build": "true"}}) + "\n",
                encoding="utf-8",
            )
        (self.repo / "server" / "src" / "__tests__").mkdir(parents=True)
        (self.repo / "server" / "package.json").write_text(
            json.dumps(
                {
                    "name": "@paperclipai/server",
                    "dependencies": {
                        "@paperclipai/plugin-sdk": "workspace:*",
                        "@paperclipai/paperclip-runner": "workspace:*",
                    },
                    "scripts": {
                        "typecheck": SERVER_TYPECHECK_PREFIX + "node scripts/typecheck-layers.mjs",
                        "build": "pnpm run prepare:runner-vendor && true",
                    },
                }
            )
            + "\n",
            encoding="utf-8",
        )
        for i in range(3):
            (self.repo / "server" / "src" / "__tests__" / f"s{i}.test.ts").write_text("// base\n", encoding="utf-8")
        self._git("add", ".")
        self._git("commit", "--quiet", "-m", "base")
        self._git("branch", "ci-base")
        for rel, text in pr_files.items():
            target = self.repo / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8")
        self._git("add", ".")
        self._git("commit", "--quiet", "-m", "pr")

        record = (
            "python3 -c 'import json, os, sys; "
            f"keys = {json.dumps(list(self.WATCHED_ENV))}; "
            "open(sys.argv[1], \"a\").write(json.dumps({\"tool\": sys.argv[2], \"argv\": sys.argv[3:], "
            "\"env\": {k: os.environ[k] for k in keys if k in os.environ}}) + \"\\n\")' "
            f"{str(self.calls)!r}"
        )
        self._stub("git", f"if [ \"${{1:-}}\" = fetch ]; then exit 0; fi\nexec {self.real_git!r} \"$@\"\n")
        self._stub(
            "pnpm",
            f"{record} pnpm \"$@\"\n"
            "if [ \"${1:-}\" = m ] && [ \"${2:-}\" = ls ]; then\n"
            f"  printf '[{{\"path\":\"{self.repo}/server\"}},{{\"path\":\"{self.repo}/packages/plugin-sdk\"}},"
            f"{{\"path\":\"{self.repo}/packages/paperclip-runner\"}}]\\n'\n"
            "fi\nexit 0\n",
        )
        self._stub("node", f"{record} node \"$@\"\nexit 0\n")
        self._stub("nix", f"{record} nix \"$@\"\nexit 0\n")

    def _git(self, *args, cwd=True):
        cmd = [self.real_git, *(("-C", str(self.repo)) if cwd else ()), *args]
        subprocess.run(cmd, check=True, env=self.git_env)

    def _stub(self, tool, body):
        path = self.bin / tool
        path.write_text("#!/usr/bin/env bash\nset -euo pipefail\n" + body, encoding="utf-8")
        path.chmod(path.stat().st_mode | stat.S_IEXEC)

    def run(self, *, memory="max", scope="changed", extra_env=None, parallel=False, unset=()):
        env = {
            **self.git_env,
            "PATH": f"{self.bin}:{path_without('cargo')}",
            "CI_TEST_SCOPE": scope,
            "CI_BASE_REF": "ci-base",
            "CI_PARALLEL_TYPECHECK_AND_TEST": "1" if parallel else "0",
            "CI_SHM_TMPDIR": "0",
            "XLAB_PNPM_CACHE": "0",
            "XLAB_TYPECHECK_CACHE": "0",
            "XLAB_DEV_SHELL": "full",
        }
        if memory is not None:
            env["XLAB_CI_MEMORY_LIMIT_BYTES"] = str(memory)
        for key in ("BASH_ENV", "XLAB_GLIBC", "PAPERCLIP_TYPECHECK_LOW_MEMORY", "PAPERCLIP_VITEST_MAX_WORKERS",
                    "XLAB_CI_RUST_REEXEC", "XLAB_CI_PRECHECKS_DONE", "XLAB_TESTS_WORKERS", *unset):
            env.pop(key, None)
        env.update(extra_env or {})
        return subprocess.run(
            ["bash", str(self.repo / ".xlab/ci.sh")], cwd=self.repo, env=env, capture_output=True, text=True
        )

    def recorded(self, tool=None):
        if not self.calls.exists():
            return []
        calls = [json.loads(line) for line in self.calls.read_text(encoding="utf-8").splitlines() if line]
        return [c for c in calls if tool is None or c["tool"] == tool]

    def vitest_calls(self):
        return [c for c in self.recorded("pnpm") if c["argv"][:2] == ["exec", "vitest"]]

    def server_typecheck_calls(self):
        return [c for c in self.recorded("node") if c["argv"][:1] == ["scripts/typecheck-layers.mjs"]]


def describe(proc):
    return f"rc={proc.returncode}\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"


SERVER_TEST = "server/src/__tests__/s0.test.ts"
SERVER_TESTS_2 = {"server/src/__tests__/s0.test.ts": "// pr\n", "server/src/__tests__/s1.test.ts": "// pr\n"}


class ChangedXlabScriptsScopeTests(unittest.TestCase):
    """APP-8312: change-scoped runs run the .xlab tests only when they can see the change."""

    def test_server_only_change_skips_xlab_scripts_but_checks_map_and_pin(self):
        with tempfile.TemporaryDirectory() as tmp:
            fx = ChangedCiFixture(tmp, pr_files={SERVER_TEST: "// pr\n"},
                                  xlab_tests={"test_fail.py": "def test_fail(self): self.fail('ran')"})
            proc = fx.run()
            self.assertEqual(proc.returncode, 0, describe(proc))
            self.assertNotIn("::: xlab-scripts\n", proc.stdout)
            self.assertIn("xlab-scripts skipped", proc.stderr)
            self.assertTrue(fx.pin_marker.exists(), "pnpm-pin must still run on every changed PR")
            self.assertIn("check-pin --probe", fx.pin_marker.read_text())

    def test_server_only_change_still_validates_ci_test_map(self):
        with tempfile.TemporaryDirectory() as tmp:
            fx = ChangedCiFixture(tmp, pr_files={SERVER_TEST: "// pr\n"},
                                  ci_test_map="server/src/missing.ts -> server/src/__tests__/s0.test.ts\n")
            proc = fx.run()
            self.assertNotEqual(proc.returncode, 0, describe(proc))
            self.assertIn("missing.ts", proc.stdout + proc.stderr)

    def test_xlab_or_tekton_change_runs_xlab_scripts(self):
        for changed in (".xlab/notes.md", ".tekton/extra.yaml", "server/package.json"):
            with self.subTest(changed=changed), tempfile.TemporaryDirectory() as tmp:
                pr_files = {changed: "{}\n" if changed.endswith(".json") else "x\n", SERVER_TEST: "// pr\n"}
                if changed == "server/package.json":
                    pr_files.pop(changed)
                    fx = ChangedCiFixture(tmp, pr_files={SERVER_TEST: "// pr\n"})
                    pkg = json.loads((fx.repo / changed).read_text())
                    pkg["description"] = "changed"
                    (fx.repo / changed).write_text(json.dumps(pkg) + "\n")
                    fx._git("commit", "--quiet", "-am", "manifest")
                else:
                    fx = ChangedCiFixture(tmp, pr_files=pr_files)
                proc = fx.run()
                self.assertEqual(proc.returncode, 0, describe(proc))
                self.assertIn("::: xlab-scripts\n", proc.stdout)
                self.assertIn("::: xlab-scripts done", proc.stdout)

    def test_failing_xlab_module_fails_the_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            fx = ChangedCiFixture(
                tmp,
                pr_files={".xlab/notes.md": "x\n"},
                xlab_tests={"test_ok.py": "def test_ok(self): pass",
                            "test_fail.py": "def test_fail(self): self.fail('boom')"},
            )
            proc = fx.run()
            self.assertNotEqual(proc.returncode, 0, describe(proc))
            self.assertIn("::: xlab-scripts failed", proc.stdout)
            self.assertIn("FAIL test_fail.py", proc.stdout)
            self.assertIn("ok   test_ok.py", proc.stdout)
            self.assertEqual(fx.recorded("pnpm"), [], "nothing may install after xlab-scripts fails")

    def test_full_scope_always_runs_xlab_scripts(self):
        with tempfile.TemporaryDirectory() as tmp:
            fx = ChangedCiFixture(tmp, pr_files={SERVER_TEST: "// pr\n"})
            proc = fx.run(scope="full")
            self.assertEqual(proc.returncode, 0, describe(proc))
            self.assertIn("::: xlab-scripts done", proc.stdout)

    def test_lane_scope_keeps_xlab_scripts_unconditional(self):
        text = CI_SH.read_text(encoding="utf-8")
        block = text[text.index("if $run_static; then\n  # The fork's own CI scripts"):]
        block = block[: block.index("\nfi\n")]
        # Only CI_TEST_SCOPE=changed consults the scope; lane/full fall through to the step.
        self.assertIn('elif [ "$scope" = changed ]; then', block)
        self.assertIn('if [ "$xlab_scripts_rc" != 1 ]; then', block)
        self.assertIn("python3 .xlab/run_xlab_tests.py", block)


class TypecheckMemoryModeTests(unittest.TestCase):
    """APP-8312: --checkers 2 without --singleThreaded on >= 16 GiB cgroups."""

    def _server_typecheck(self, *, memory, override=None, parallel=False):
        with tempfile.TemporaryDirectory() as tmp:
            fx = ChangedCiFixture(tmp, pr_files={"server/src/app.ts": "export {};\n", SERVER_TEST: "// pr\n"})
            extra = {} if override is None else {"PAPERCLIP_TYPECHECK_LOW_MEMORY": override}
            proc = fx.run(memory=memory, extra_env=extra, parallel=parallel)
            self.assertEqual(proc.returncode, 0, describe(proc))
            calls = fx.server_typecheck_calls()
            self.assertEqual(len(calls), 1, describe(proc))
            return calls[0]

    def test_large_or_unlimited_cgroup_uses_two_checkers(self):
        for memory in (24 * GIB, 16 * GIB, "max", 9223372036854771712):
            for parallel in (False, True):
                with self.subTest(memory=memory, parallel=parallel):
                    call = self._server_typecheck(memory=memory, parallel=parallel)
                    self.assertEqual(call["argv"], ["scripts/typecheck-layers.mjs", "--checkers", "2"])
                    self.assertEqual(call["env"].get("PAPERCLIP_TYPECHECK_LOW_MEMORY"), "0")

    def test_small_or_unknown_cgroup_stays_single_threaded(self):
        for memory in (16 * GIB - 1, 12 * GIB, 8 * GIB, "garbage"):
            with self.subTest(memory=memory):
                call = self._server_typecheck(memory=memory)
                self.assertEqual(call["argv"], ["scripts/typecheck-layers.mjs"])
                self.assertEqual(call["env"].get("PAPERCLIP_TYPECHECK_LOW_MEMORY"), "1")

    def test_explicit_caller_setting_wins(self):
        call = self._server_typecheck(memory=24 * GIB, override="1")
        self.assertEqual(call["argv"], ["scripts/typecheck-layers.mjs"])
        self.assertEqual(call["env"].get("PAPERCLIP_TYPECHECK_LOW_MEMORY"), "1")
        call = self._server_typecheck(memory=8 * GIB, override="0")
        self.assertEqual(call["argv"], ["scripts/typecheck-layers.mjs", "--checkers", "2"])
        self.assertEqual(call["env"].get("PAPERCLIP_TYPECHECK_LOW_MEMORY"), "0")

    def test_whole_workspace_typecheck_keeps_low_memory(self):
        with tempfile.TemporaryDirectory() as tmp:
            fx = ChangedCiFixture(tmp, pr_files={SERVER_TEST: "// pr\n"})
            proc = fx.run(scope="full", memory=24 * GIB)
            self.assertEqual(proc.returncode, 0, describe(proc))
            recursive = [c for c in fx.recorded("pnpm") if c["argv"][:1] == ["-r"] and c["argv"][-1] == "typecheck"]
            self.assertEqual(len(recursive), 1, describe(proc))
            self.assertEqual(recursive[0]["env"].get("PAPERCLIP_TYPECHECK_LOW_MEMORY"), "1")


class ServerVitestWorkersTests(unittest.TestCase):
    """APP-8312: changed server suites run two files at a time on >= 16 GiB cgroups."""

    def _server_vitest_env(self, *, pr_files, memory, extra_env=None, parallel=False):
        with tempfile.TemporaryDirectory() as tmp:
            fx = ChangedCiFixture(tmp, pr_files=pr_files)
            proc = fx.run(memory=memory, extra_env=extra_env, parallel=parallel)
            self.assertEqual(proc.returncode, 0, describe(proc))
            calls = fx.vitest_calls()
            self.assertEqual(len(calls), 1, describe(proc))
            return calls[0]["env"]

    def test_two_server_files_on_large_cgroup_use_two_workers(self):
        for parallel in (False, True):
            with self.subTest(parallel=parallel):
                env = self._server_vitest_env(pr_files=SERVER_TESTS_2, memory=24 * GIB, parallel=parallel)
                self.assertEqual(env.get("PAPERCLIP_VITEST_MAX_WORKERS"), "2")
                self.assertEqual(env.get("PAPERCLIP_VITEST_HOOK_TIMEOUT_MS"), "120000")

    def test_small_cgroup_or_single_file_stays_serial(self):
        for pr_files, memory in ((SERVER_TESTS_2, 12 * GIB), ({SERVER_TEST: "// pr\n"}, 24 * GIB)):
            with self.subTest(files=len(pr_files), memory=memory):
                env = self._server_vitest_env(pr_files=pr_files, memory=memory)
                self.assertNotIn("PAPERCLIP_VITEST_MAX_WORKERS", env)

    def test_explicit_caller_setting_wins(self):
        env = self._server_vitest_env(pr_files=SERVER_TESTS_2, memory=24 * GIB,
                                      extra_env={"PAPERCLIP_VITEST_MAX_WORKERS": "1"})
        self.assertEqual(env.get("PAPERCLIP_VITEST_MAX_WORKERS"), "1")

    def test_full_scope_suite_is_unchanged(self):
        with tempfile.TemporaryDirectory() as tmp:
            fx = ChangedCiFixture(tmp, pr_files=SERVER_TESTS_2)
            proc = fx.run(scope="full", memory=24 * GIB)
            self.assertEqual(proc.returncode, 0, describe(proc))
            full = [c for c in fx.recorded("pnpm") if c["argv"] == ["test:run"]]
            self.assertEqual(len(full), 1, describe(proc))
            self.assertNotIn("PAPERCLIP_VITEST_MAX_WORKERS", full[0]["env"])

    def test_control_variables_never_reach_tests(self):
        env = self._server_vitest_env(pr_files=SERVER_TESTS_2, memory=24 * GIB)
        for key in ("XLAB_CI_MEMORY_LIMIT_BYTES", "XLAB_CI_RUST_REEXEC", "XLAB_CI_PRECHECKS_DONE"):
            self.assertNotIn(key, env)


POD_CGROUP = "/kubepods/burstable/pod0123/cri-containerd-abcd"


def write_sysroot(root, *, proc_cgroup=None, files=None, meminfo_kib=None):
    """A fake / for ci.sh's XLAB_CI_SYSROOT: /proc/self/cgroup, cgroup files
    relative to /sys/fs/cgroup, and /proc/meminfo's MemTotal."""
    root = pathlib.Path(root)
    (root / "sys/fs/cgroup").mkdir(parents=True)
    (root / "sys/fs/cgroup/cgroup.controllers").write_text("cpu memory pids\n", encoding="utf-8")
    (root / "proc/self").mkdir(parents=True)
    if proc_cgroup is not None:
        (root / "proc/self/cgroup").write_text(proc_cgroup, encoding="utf-8")
    for rel, text in (files or {}).items():
        target = root / "sys/fs/cgroup" / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
    if meminfo_kib is not None:
        (root / "proc/meminfo").write_text(
            f"MemTotal:       {meminfo_kib} kB\nMemFree:        1024 kB\n", encoding="utf-8"
        )
    return root


class CheckWriteProbeTests(unittest.TestCase):
    def run_probe(self, path, files):
        with tempfile.TemporaryDirectory() as tmp:
            root = write_sysroot(pathlib.Path(tmp) / "root", proc_cgroup=f"0::{path}\n", files=files)
            fx = ChangedCiFixture(tmp, pr_files={"server/src/app.ts": "export {};\n", **SERVER_TESTS_2})
            proc = fx.run(extra_env={"XLAB_CI_SYSROOT": str(root), "CI_USERNS_NONROOT_UID": "1000"})
            self.assertEqual(proc.returncode, 0, describe(proc))
            return [line for line in proc.stderr.splitlines() if line.startswith("xlab_io snapshot=")]

    def test_container_totals_include_shell_entry_and_exit(self):
        lines = self.run_probe(POD_CGROUP, {
            "io.stat": "259:1 wbytes=999999\n",
            f"{POD_CGROUP.lstrip('/')}/io.stat": "259:1 rbytes=5 wbytes=32 wios=1\n8:0 wbytes=0\n",
        })
        self.assertEqual(lines, [
            f"xlab_io snapshot={point} device={dev} total_write_bytes={total}"
            for point in ("shell", "exit") for dev, total in (("259:1", 32), ("8:0", 0))
        ])

    def test_missing_step_data_never_falls_back_to_host(self):
        self.assertEqual(self.run_probe(POD_CGROUP, {"io.stat": "259:1 wbytes=999999\n"}), [
            "xlab_io snapshot=shell status=unavailable",
            "xlab_io snapshot=exit status=unavailable",
        ])


class RealPodMemoryProbeTests(unittest.TestCase):
    """APP-8346: the probe reads the run step's own cgroup, as test-affected's
    pod lays it out, not only the XLAB_CI_MEMORY_LIMIT_BYTES hook.

    nix-v1's run step is privileged, so it keeps the host cgroup namespace:
    /sys/fs/cgroup is the node's root (no memory.max there) and the step's
    limit sits under the path /proc/self/cgroup names. Before APP-8346 ci.sh
    read only /sys/fs/cgroup/memory.max, saw "unknown" and stayed single
    threaded with serial server vitest.
    """

    def _run(self, **sysroot):
        with tempfile.TemporaryDirectory() as tmp:
            root = write_sysroot(pathlib.Path(tmp) / "sysroot", **sysroot)
            fx = ChangedCiFixture(tmp, pr_files={"server/src/app.ts": "export {};\n", **SERVER_TESTS_2})
            proc = fx.run(memory=None, extra_env={"XLAB_CI_SYSROOT": str(root)})
            self.assertEqual(proc.returncode, 0, describe(proc))
            typecheck, vitest = fx.server_typecheck_calls(), fx.vitest_calls()
            self.assertEqual((len(typecheck), len(vitest)), (1, 1), describe(proc))
            self.assertNotIn("XLAB_CI_SYSROOT", json.dumps(fx.recorded()))
            return proc, typecheck[0], vitest[0]["env"]

    def assertLarge(self, proc, typecheck, vitest_env, limit):
        self.assertIn(f"::: memory: cgroup memory limit {limit} ", proc.stdout)
        self.assertIn("large=true", proc.stdout)
        self.assertEqual(typecheck["argv"], ["scripts/typecheck-layers.mjs", "--checkers", "2"])
        self.assertEqual(typecheck["env"].get("PAPERCLIP_TYPECHECK_LOW_MEMORY"), "0")
        self.assertIn(
            "::: typecheck @paperclipai/server: PAPERCLIP_TYPECHECK_LOW_MEMORY=0 "
            f"node scripts/typecheck-layers.mjs --checkers 2 (cgroup memory limit {limit})",
            proc.stdout,
        )
        self.assertIn(f"::: test server: 2 files, 2 at a time (cgroup memory limit {limit})", proc.stdout)
        self.assertEqual(vitest_env.get("PAPERCLIP_VITEST_MAX_WORKERS"), "2")

    def assertSmall(self, proc, typecheck, vitest_env):
        self.assertIn("large=false", proc.stdout)
        self.assertEqual(typecheck["argv"], ["scripts/typecheck-layers.mjs"])
        self.assertEqual(typecheck["env"].get("PAPERCLIP_TYPECHECK_LOW_MEMORY"), "1")
        self.assertNotIn("PAPERCLIP_VITEST_MAX_WORKERS", vitest_env)

    def test_host_cgroup_namespace_reads_the_containers_own_limit(self):
        proc, typecheck, vitest = self._run(
            proc_cgroup=f"0::{POD_CGROUP}\n",
            files={
                "kubepods/memory.max": f"{64 * GIB}\n",
                "kubepods/burstable/memory.max": "max\n",
                "kubepods/burstable/pod0123/memory.max": "max\n",
                f"{POD_CGROUP.lstrip('/')}/memory.max": f"{24 * GIB}\n",
            },
            meminfo_kib=8 * 1024 * 1024,
        )
        self.assertLarge(proc, typecheck, vitest, 24 * GIB)
        self.assertIn(f"/sys/fs/cgroup{POD_CGROUP}/memory.max", proc.stdout)

    def test_no_limit_on_the_container_or_pod_is_large(self):
        # The pod Verifier saw on APP-8314: an 11Gi request and no limit series.
        proc, typecheck, vitest = self._run(
            proc_cgroup=f"0::{POD_CGROUP}\n",
            files={
                "kubepods/burstable/pod0123/memory.max": "max\n",
                f"{POD_CGROUP.lstrip('/')}/memory.max": "max\n",
            },
        )
        self.assertLarge(proc, typecheck, vitest, "max")

    def test_tightest_ancestor_limit_wins(self):
        proc, typecheck, vitest = self._run(
            proc_cgroup=f"0::{POD_CGROUP}\n",
            files={
                "kubepods/memory.max": f"{12 * GIB}\n",
                f"{POD_CGROUP.lstrip('/')}/memory.max": "max\n",
            },
        )
        self.assertSmall(proc, typecheck, vitest)
        self.assertIn(f"cgroup memory limit {12 * GIB} (/sys/fs/cgroup/kubepods/memory.max)", proc.stdout)

    def test_private_namespace_sandbox_limit_stays_small(self):
        proc, typecheck, vitest = self._run(
            proc_cgroup="0::/\n", files={"memory.max": f"{8 * GIB}\n"}, meminfo_kib=64 * 1024 * 1024
        )
        self.assertSmall(proc, typecheck, vitest)

    def test_cgroup_v1_container_path(self):
        proc, typecheck, vitest = self._run(
            proc_cgroup=f"12:pids:{POD_CGROUP}\n5:memory:{POD_CGROUP}\n",
            files={f"memory{POD_CGROUP}/memory.limit_in_bytes": "9223372036854771712\n"},
        )
        self.assertLarge(proc, typecheck, vitest, "max")

    def test_no_cgroup_file_falls_back_to_mem_total(self):
        proc, typecheck, vitest = self._run(proc_cgroup=f"0::{POD_CGROUP}\n", meminfo_kib=64 * 1024 * 1024)
        self.assertLarge(proc, typecheck, vitest, f"unknown, MemTotal {64 * 1024 * 1024} kB")
        for meminfo_kib in (8 * 1024 * 1024, None):
            with self.subTest(meminfo_kib=meminfo_kib):
                proc, typecheck, vitest = self._run(proc_cgroup=f"0::{POD_CGROUP}\n", meminfo_kib=meminfo_kib)
                self.assertSmall(proc, typecheck, vitest)


class JsShellRustGuardTests(unittest.TestCase):
    """APP-8312: a plan that needs cargo never runs halfway in the #js shell."""

    RUNNER_CHANGE = {"packages/paperclip-runner/src/index.ts": "export const x = 1;\n"}

    def test_js_shell_reenters_full_shell_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            fx = ChangedCiFixture(tmp, pr_files=self.RUNNER_CHANGE)
            proc = fx.run(extra_env={"XLAB_DEV_SHELL": "js"})
            self.assertEqual(proc.returncode, 0, describe(proc))
            self.assertIn("re-running in nix develop path:./.xlab", proc.stdout)
            nix = fx.recorded("nix")
            self.assertEqual(len(nix), 1, describe(proc))
            self.assertEqual(
                nix[0]["argv"], ["develop", "path:./.xlab", "--command", "bash", str(fx.repo / ".xlab/ci.sh")]
            )
            self.assertEqual(nix[0]["env"].get("XLAB_CI_RUST_REEXEC"), "1")
            self.assertEqual(nix[0]["env"].get("XLAB_CI_PRECHECKS_DONE"), "1")
            self.assertEqual([c for c in fx.recorded("pnpm") if c["argv"][:1] == ["install"]], [])

    def test_selected_test_that_runs_cargo_reenters_without_building_the_runner(self):
        with tempfile.TemporaryDirectory() as tmp:
            fx = ChangedCiFixture(tmp, pr_files={
                "server/src/__tests__/builds-it.test.ts": 'execFileSync("cargo", ["build", "--release"]);\n',
            })
            proc = fx.run(extra_env={"XLAB_DEV_SHELL": "js"})
            self.assertEqual(proc.returncode, 0, describe(proc))
            self.assertIn("runner_rust=no cargo=yes", proc.stderr)
            self.assertEqual(len(fx.recorded("nix")), 1, describe(proc))

    def test_reentered_run_skips_prechecks_and_fails_fast_without_cargo(self):
        with tempfile.TemporaryDirectory() as tmp:
            fx = ChangedCiFixture(tmp, pr_files=self.RUNNER_CHANGE)
            proc = fx.run(extra_env={"XLAB_DEV_SHELL": "js", "XLAB_CI_RUST_REEXEC": "1", "XLAB_CI_PRECHECKS_DONE": "1"})
            self.assertEqual(proc.returncode, 1, describe(proc))
            self.assertEqual(fx.recorded("nix"), [], "re-entry happens at most once")
            self.assertFalse(fx.pin_marker.exists())
            self.assertIn("cargo is not on PATH", proc.stderr)
            self.assertIn("Failed step: toolchain", proc.stdout + proc.stderr)

    def test_no_cargo_outside_js_shell_fails_before_install(self):
        with tempfile.TemporaryDirectory() as tmp:
            fx = ChangedCiFixture(tmp, pr_files=self.RUNNER_CHANGE)
            proc = fx.run(extra_env={"XLAB_DEV_SHELL": "full"})
            self.assertEqual(proc.returncode, 1, describe(proc))
            self.assertEqual(fx.recorded("nix"), [])
            self.assertIn("nix develop path:./.xlab --command .xlab/ci.sh", proc.stderr)
            self.assertEqual([c for c in fx.recorded("pnpm") if c["argv"][:1] == ["install"]], [])

    def test_cargo_on_path_proceeds(self):
        with tempfile.TemporaryDirectory() as tmp:
            fx = ChangedCiFixture(tmp, pr_files=self.RUNNER_CHANGE)
            fx._stub("cargo", "exit 0\n")
            proc = fx.run(extra_env={"XLAB_DEV_SHELL": "js"})
            self.assertEqual(proc.returncode, 0, describe(proc))
            self.assertEqual(fx.recorded("nix"), [])
            self.assertTrue([c for c in fx.recorded("pnpm") if c["argv"][:1] == ["install"]])

    def test_js_shell_without_rust_needs_no_reentry(self):
        with tempfile.TemporaryDirectory() as tmp:
            fx = ChangedCiFixture(tmp, pr_files={SERVER_TEST: "// pr\n"})
            proc = fx.run(extra_env={"XLAB_DEV_SHELL": "js"})
            self.assertEqual(proc.returncode, 0, describe(proc))
            self.assertEqual(fx.recorded("nix"), [])


if __name__ == "__main__":
    unittest.main()

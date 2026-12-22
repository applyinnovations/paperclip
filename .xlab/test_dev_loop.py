"""Tests for the local dev-loop (.xlab/dev.sh pr-check, retry-failed,
install-hooks, and .xlab/pre-push-hook.sh).

    python3 -m unittest discover -s .xlab -p 'test_*.py'
"""

import json
import os
import pathlib
import shutil
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest

HERE = pathlib.Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import gitfixture  # noqa: E402
from xlab_test_git import real_git  # noqa: E402

REAL_GIT = real_git()
DEV_SH = HERE / "dev.sh"
PNPM_INSTALL_SH = HERE / "pnpm_install.sh"
DEV_LOOP_PY = HERE / "dev_loop.py"
RUN_XLAB_TESTS = HERE / "run_xlab_tests.py"
PRE_PUSH_HOOK = HERE / "pre-push-hook.sh"
CI_SCOPE = HERE / "ci_scope.py"
CI_TEST_MAP = HERE / "ci_test_map.py"
FORK_GUARD = HERE / "fork_guard.py"
DENYLIST = HERE / "fork-guard-denylist.txt"


def _write(path, text, executable=False):
    path = pathlib.Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    if executable:
        path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def _git(repo, *args, check=True, env=None):
    return subprocess.run(
        [REAL_GIT, *args],
        cwd=repo,
        check=check,
        capture_output=True,
        text=True,
        env=gitfixture.git_env({**os.environ, **(env or {})}),
    )


def _create_sandbox_repo(root):
    """Create a minimal hermetic git repo with real .xlab scripts on branch `xlab`."""
    root = pathlib.Path(root)
    root.mkdir(parents=True, exist_ok=True)
    _git(root, "init", "-b", "xlab")
    _git(root, "config", "user.email", "dev-loop-test@example.com")
    _git(root, "config", "user.name", "Dev Loop Test")

    # Copy the real .xlab scripts into the temp repo.
    xlab = root / ".xlab"
    xlab.mkdir(parents=True, exist_ok=True)
    for src in (DEV_SH, PNPM_INSTALL_SH, DEV_LOOP_PY, PRE_PUSH_HOOK, CI_SCOPE, CI_TEST_MAP, FORK_GUARD, DENYLIST,
                RUN_XLAB_TESTS):
        dst = xlab / src.name
        shutil.copy2(src, dst)
        if src in (DEV_SH, DEV_LOOP_PY, PRE_PUSH_HOOK, FORK_GUARD):
            dst.chmod(dst.stat().st_mode | stat.S_IXUSR)

    _write(xlab / ".gitignore", ".cache/\n__pycache__/\n")
    _write(root / ".gitignore", "node_modules/\n")
    _write(xlab / "ci-test-map.txt", "# empty test map for unit tests\n")
    _write(
        xlab / "test_dummy.py",
        textwrap.dedent("""\
            import unittest
            class DummyTest(unittest.TestCase):
                def test_ok(self):
                    self.assertTrue(True)
        """),
    )

    # Minimal pnpm workspace + standalone package layout.
    _write(
        root / "pnpm-workspace.yaml",
        textwrap.dedent("""\
            packages:
              - "server"
              - "packages/*"
              - "!packages/plugins/sandbox-providers/**"
        """),
    )
    _write(root / "pnpm-lock.yaml", "lockfileVersion: '9.0'\n")
    _write(root / "package.json", json.dumps({"name": "paperclip-test", "private": True}) + "\n")
    _write(
        root / "server/package.json",
        json.dumps({
            "name": "@paperclipai/server",
            "dependencies": {"@paperclipai/shared": "workspace:*"},
            "scripts": {"typecheck": "echo ok", "build": "echo ok"},
        }) + "\n",
    )
    _write(
        root / "packages/shared/package.json",
        json.dumps({
            "name": "@paperclipai/shared",
            "scripts": {"typecheck": "echo ok", "build": "echo ok"},
        }) + "\n",
    )
    _write(
        root / "packages/plugins/sandbox-providers/custom/package.json",
        json.dumps({
            "name": "@paperclipai/sandbox-custom",
            "scripts": {"typecheck": "echo ok", "build": "echo ok"},
        }) + "\n",
    )
    _write(root / "tests/runner-e2e/vitest.config.ts", "export default {};\n")
    _write(root / "scripts/ensure-plugin-build-deps.mjs", "// noop\n")
    _write(root / "scripts/ensure-workspace-package-links.ts", "// noop\n")
    _write(root / "scripts/link-plugin-dev-sdk.mjs", "// noop\n")
    _write(root / "scripts/ci-profile/node-test.mjs", "// noop\n")
    _write(root / "README.md", "# test repo\n")

    _git(root, "add", ".")
    _git(root, "commit", "-m", "initial commit")
    # Create origin/xlab pointing to initial xlab commit so default --base resolves.
    _git(root, "update-ref", "refs/remotes/origin/xlab", "HEAD")
    _git(root, "checkout", "-b", "feat/test-branch")
    return root


def _install_mock_toolchain(bin_dir, log_file, state_file):
    """Install lightweight mock pnpm/node/cargo/lsof binaries on PATH."""
    bin_dir = pathlib.Path(bin_dir)
    bin_dir.mkdir(parents=True, exist_ok=True)

    # Stub cargo & lsof so has_toolchain() succeeds without invoking nix develop.
    for tool in ("cargo", "lsof"):
        _write(bin_dir / tool, "#!/usr/bin/env bash\nexit 0\n", executable=True)

    # The mock node below would also run a node-script git launcher (agent
    # sandboxes), so scripts under test get the real git binary first.
    if REAL_GIT and not os.path.exists(bin_dir / "git"):
        os.symlink(REAL_GIT, bin_dir / "git")

    # Mock pnpm: logs every invocation, handles install, typecheck, and vitest JSON output.
    _write(
        bin_dir / "pnpm",
        textwrap.dedent(f"""\
            #!/usr/bin/env python3
            import json, os, pathlib, sys

            log_path = pathlib.Path({str(log_file)!r})
            state_path = pathlib.Path({str(state_file)!r})
            args = sys.argv[1:]
            cwd = pathlib.Path.cwd()

            with log_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({{
                    "tool": "pnpm",
                    "cwd": str(cwd),
                    "args": args,
                    "emit_only": os.environ.get("PAPERCLIP_TSC_EMIT_ONLY", ""),
                }}) + "\\n")

            state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.exists() else {{}}

            if args and args[0] == "install":
                if "--dir" in args:
                    d = pathlib.Path(args[args.index("--dir") + 1])
                    (d / "node_modules").mkdir(parents=True, exist_ok=True)
                else:
                    (cwd / "node_modules").mkdir(parents=True, exist_ok=True)
                sys.exit(0)

            if "run" in args and "typecheck" in args:
                if state.get("fail_typecheck"):
                    print("mock typecheck error", file=sys.stderr)
                    sys.exit(1)
                sys.exit(0)

            if "build" in args and "vitest" not in args:
                fail_builds = state.get("fail_builds")
                if fail_builds is True:
                    print("mock build error", file=sys.stderr)
                    sys.exit(1)
                if isinstance(fail_builds, list):
                    for needle in fail_builds:
                        if needle in args:
                            print(f"mock build error for {{needle}}", file=sys.stderr)
                            sys.exit(1)
                sys.exit(0)

            if "vitest" in args and "run" in args:
                # Determine working dir for --dir invocations.
                run_dir = cwd
                if "--dir" in args:
                    run_dir = (cwd / args[args.index("--dir") + 1]).resolve()
                out_json = None
                vitest_files = []
                i = args.index("run") + 1
                while i < len(args):
                    a = args[i]
                    if a.startswith("--outputFile.json="):
                        out_json = a.split("=", 1)[1]
                        i += 1
                    elif a in ("--config", "-t", "--reporter"):
                        i += 2
                    elif a.startswith("-"):
                        i += 1
                    else:
                        vitest_files.append(a)
                        i += 1

                failing = set(state.get("failing_files", []))
                assertion_failing = set(state.get("assertion_failing_files", []))
                corrupt_json_for = set(state.get("corrupt_json_for", []))
                repo_root = cwd.resolve()

                results = []
                any_fail = False
                corrupt = False
                for f in vitest_files:
                    abs_f = (run_dir / f).resolve()
                    rel = abs_f.relative_to(repo_root).as_posix()
                    if rel in corrupt_json_for:
                        corrupt = True
                        any_fail = True
                    elif rel in failing:
                        any_fail = True
                        results.append({{
                            "name": str(abs_f),
                            "status": "failed",
                            "assertionResults": [{{"status": "failed", "title": "boom"}}],
                        }})
                        # Emit a duplicate entry to verify deduplication.
                        results.append({{
                            "name": str(abs_f),
                            "status": "failed",
                            "assertionResults": [{{"status": "failed", "title": "boom 2"}}],
                        }})
                    elif rel in assertion_failing:
                        any_fail = True
                        results.append({{
                            "name": str(abs_f),
                            "status": "unknown",
                            "assertionResults": [{{"status": "failed", "title": "assert fail"}}],
                        }})
                    else:
                        results.append({{
                            "name": str(abs_f),
                            "status": "passed",
                            "assertionResults": [{{"status": "passed", "title": "ok"}}],
                        }})

                if out_json:
                    p = pathlib.Path(out_json)
                    p.parent.mkdir(parents=True, exist_ok=True)
                    if corrupt:
                        p.write_text("{{not valid json", encoding="utf-8")
                    else:
                        p.write_text(json.dumps({{
                            "success": not any_fail,
                            "testResults": results,
                        }}), encoding="utf-8")

                sys.exit(1 if any_fail else 0)

            sys.exit(0)
        """),
        executable=True,
    )

    # Mock node: handles helper scripts and node-test.mjs.
    _write(
        bin_dir / "node",
        textwrap.dedent(f"""\
            #!/usr/bin/env python3
            import json, pathlib, sys

            log_path = pathlib.Path({str(log_file)!r})
            state_path = pathlib.Path({str(state_file)!r})
            args = sys.argv[1:]

            with log_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({{"tool": "node", "args": args}}) + "\\n")

            state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.exists() else {{}}
            failing = set(state.get("failing_files", []))

            if args and args[0] == "scripts/ci-profile/node-test.mjs":
                for f in args[1:]:
                    if f.lstrip("./") in failing:
                        print(f"node-test failed: {{f}}", file=sys.stderr)
                        sys.exit(1)
            sys.exit(0)
        """),
        executable=True,
    )


def _base_env(bin_dir):
    env = gitfixture.git_env(os.environ)
    env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
    env["XLAB_GLIBC"] = "1"
    env["FORK_GUARD_NO_FETCH"] = "1"
    # Ensure clean_env strips sandbox junk like OPENAI_BASE_URL.
    env["OPENAI_BASE_URL"] = ""
    return env


class PrCheckFastSkipTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = _create_sandbox_repo(pathlib.Path(self.tmp.name) / "repo")
        self.bin_dir = pathlib.Path(self.tmp.name) / "bin"
        self.log_file = pathlib.Path(self.tmp.name) / "calls.jsonl"
        self.state_file = pathlib.Path(self.tmp.name) / "state.json"
        _install_mock_toolchain(self.bin_dir, self.log_file, self.state_file)
        self.env = _base_env(self.bin_dir)

    def tearDown(self):
        self.tmp.cleanup()

    def test_fast_skip_on_docs_and_xlab_only_change(self):
        _write(self.repo / ".xlab/notes.md", "# docs only\n")
        _git(self.repo, "add", ".xlab/notes.md")
        _git(self.repo, "commit", "-m", "docs: add xlab notes")

        # Seed a stale failed-tests.txt to verify fast-skip clears it.
        cache = self.repo / ".xlab/.cache"
        cache.mkdir(parents=True, exist_ok=True)
        (cache / "failed-tests.txt").write_text("server/src/__tests__/old.test.ts\n", encoding="utf-8")

        # Run WITHOUT XLAB_GLIBC / cargo to verify fast-skip does not even need Nix.
        no_nix_env = gitfixture.git_env(os.environ)
        no_nix_env.pop("XLAB_GLIBC", None)
        no_nix_env["FORK_GUARD_NO_FETCH"] = "1"
        res = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=no_nix_env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("pr-check fast-skip", res.stderr)
        self.assertFalse(self.log_file.exists(), "pnpm/node should not run on fast-skip")
        self.assertFalse((cache / "failed-tests.txt").exists())

        stamp = (cache / "pr-check.passed").read_text(encoding="utf-8").strip().split()
        head = _git(self.repo, "rev-parse", "HEAD").stdout.strip()
        self.assertEqual(stamp[0], head)
        self.assertTrue(stamp[1].endswith("Z"))

    def test_xlab_unit_tests_run_without_git_wrapper_scripts_on_path(self):
        # Agent sandboxes put a node `git` launcher first on PATH; through it
        # the .xlab suite took 254-727 s instead of ~60 s (APP-4880). The unit
        # test stage must substitute native git for the test process and its
        # children while preserving every other tool from the wrapper directory
        # (including when that directory holds the only `python3`); fork-guard
        # keeps the caller's git.
        wrapper_dir = pathlib.Path(self.tmp.name) / "profile-bin"
        native_git_dir = pathlib.Path(self.tmp.name) / "native-git"
        sys_bin_dir = pathlib.Path(self.tmp.name) / "sys-bin"
        test_tmpdir = pathlib.Path(self.tmp.name) / "pr-check-tmp"
        wrapper_dir.mkdir()
        native_git_dir.mkdir()
        sys_bin_dir.mkdir()
        test_tmpdir.mkdir()

        marker = pathlib.Path(self.tmp.name) / "wrapper-called"
        probe_out = pathlib.Path(self.tmp.name) / "stage2-probe.json"

        _write(
            wrapper_dir / "git",
            f'#!/usr/bin/env bash\necho called >>{str(marker)!r}\nexec {REAL_GIT!r} "$@"\n',
            executable=True,
        )
        os.symlink(sys.executable, wrapper_dir / "python3")
        _write(
            wrapper_dir / "suite-tool",
            "#!/usr/bin/env bash\nprintf 'ok-from-wrapper-dir\\n'\n",
            executable=True,
        )
        os.symlink(REAL_GIT, native_git_dir / "git")

        # Provide only the basic POSIX utilities dev.sh needs, with NO python3
        # and NO git, so wrapper_dir is the sole provider of python3 and
        # suite-tool while native_git_dir is the sole provider of native git.
        for util in ("bash", "sh", "env", "dirname", "date", "rm", "mktemp", "ln", "head", "tr"):
            target = shutil.which(util)
            self.assertIsNotNone(target, f"required utility {util!r} not found on PATH")
            os.symlink(target, sys_bin_dir / util)

        _write(
            self.repo / ".xlab/test_which_git.py",
            textwrap.dedent(f"""\
                import json, os, pathlib, shutil, subprocess, unittest
                class WhichGitTest(unittest.TestCase):
                    def test_record(self):
                        marker_path = pathlib.Path({str(marker)!r})
                        before = len(marker_path.read_text(encoding="utf-8").splitlines()) if marker_path.exists() else 0
                        subprocess.run(["git", "--version"], check=True, capture_output=True, text=True)
                        child = subprocess.run(
                            ["sh", "-c", 'printf "%s\\n%s\\n" "$(command -v git)" "$(suite-tool)" && git --version >/dev/null'],
                            check=True,
                            capture_output=True,
                            text=True,
                        )
                        child_lines = child.stdout.splitlines()
                        after = len(marker_path.read_text(encoding="utf-8").splitlines()) if marker_path.exists() else 0
                        pathlib.Path({str(probe_out)!r}).write_text(
                            json.dumps({{
                                "which_git": shutil.which("git") or "",
                                "real_git": os.path.realpath(shutil.which("git") or ""),
                                "which_python3": shutil.which("python3") or "",
                                "which_suite_tool": shutil.which("suite-tool") or "",
                                "child_which_git": child_lines[0] if len(child_lines) > 0 else "",
                                "child_suite_tool_out": child_lines[1] if len(child_lines) > 1 else "",
                                "marker_lines_before": before,
                                "marker_lines_after": after,
                            }}),
                            encoding="utf-8",
                        )
            """),
        )
        _write(self.repo / ".xlab/notes.md", "# docs only\n")
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "docs: note")

        env = dict(self.env)
        # A sandbox BASH_ENV re-exports its own PATH in every bash it starts.
        env.pop("BASH_ENV", None)
        env["PATH"] = f"{wrapper_dir}:{native_git_dir}:{sys_bin_dir}"
        env["TMPDIR"] = str(test_tmpdir)
        res = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=env,
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn("pr-check fast-skip", res.stderr)

        probe = json.loads(probe_out.read_text(encoding="utf-8"))
        self.assertTrue(probe["which_git"], "unit test stage found no git")
        self.assertFalse(probe["which_git"].startswith(str(wrapper_dir)), probe["which_git"])
        self.assertEqual(probe["real_git"], os.path.realpath(REAL_GIT))
        self.assertEqual(probe["which_python3"], str(wrapper_dir / "python3"))
        self.assertEqual(probe["which_suite_tool"], str(wrapper_dir / "suite-tool"))
        self.assertEqual(probe["child_which_git"], probe["which_git"])
        self.assertEqual(probe["child_suite_tool_out"], "ok-from-wrapper-dir")
        self.assertGreater(probe["marker_lines_before"], 0, "fork-guard should still use the caller's git")
        self.assertEqual(
            probe["marker_lines_after"],
            probe["marker_lines_before"],
            "unit test stage and its child processes must not invoke the git wrapper",
        )
        self.assertEqual(list(test_tmpdir.iterdir()), [], "temporary native-git shim dir must be cleaned up")

    def test_fast_skip_dirty_tree_warns_and_does_not_stamp(self):
        _write(self.repo / ".xlab/notes.md", "# committed\n")
        _git(self.repo, "add", ".xlab/notes.md")
        _git(self.repo, "commit", "-m", "docs: committed")
        _write(self.repo / ".xlab/notes.md", "# uncommitted edit\n")

        res = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("WARNING: working tree has uncommitted changes", res.stderr)
        self.assertIn("working tree is dirty", res.stderr)
        self.assertFalse((self.repo / ".xlab/.cache/pr-check.passed").exists())

    def test_pr_check_fails_when_fork_guard_fails(self):
        # Touch README.md (outside .xlab) without a patch record -> fork-guard fails.
        _write(self.repo / "README.md", "# edited without patch record\n")
        _git(self.repo, "add", "README.md")
        _git(self.repo, "commit", "-m", "docs: unrecorded edit")

        res = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("fork-guard", res.stderr)
        self.assertFalse((self.repo / ".xlab/.cache/pr-check.passed").exists())


class FailedTestExtractionAndRetryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = _create_sandbox_repo(pathlib.Path(self.tmp.name) / "repo")
        self.bin_dir = pathlib.Path(self.tmp.name) / "bin"
        self.log_file = pathlib.Path(self.tmp.name) / "calls.jsonl"
        self.state_file = pathlib.Path(self.tmp.name) / "state.json"
        _install_mock_toolchain(self.bin_dir, self.log_file, self.state_file)
        self.env = _base_env(self.bin_dir)

        # Add test files across all 5 routing buckets + valid patch record.
        _write(self.repo / "server/src/__tests__/a.test.ts", "export {};\n")
        _write(self.repo / "server/src/__tests__/b.test.ts", "export {};\n")
        _write(self.repo / "packages/shared/src/c.test.ts", "export {};\n")
        _write(self.repo / "tests/runner-e2e/d.test.ts", "export {};\n")
        _write(self.repo / "tests/runner-e2e/e.node-test.ts", "import test from 'node:test';\n")
        _write(
            self.repo / "packages/plugins/sandbox-providers/custom/src/f.test.ts",
            "export {};\n",
        )
        _write(
            self.repo / ".xlab/patches/test-change.md",
            "# Test change\n\n- Branch: `feat/test-branch`\n- Disposition: keep-minimal\n- Upstream status: Not yet offered\n\nTest fixture.\n",
        )
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "feat: add multi-bucket tests")

    def tearDown(self):
        self.tmp.cleanup()

    def _set_state(self, data):
        self.state_file.write_text(json.dumps(data), encoding="utf-8")

    def _read_calls(self):
        if not self.log_file.exists():
            return []
        return [json.loads(line) for line in self.log_file.read_text(encoding="utf-8").splitlines() if line.strip()]

    def test_pr_check_extracts_failed_tests_and_retry_failed_prunes_passing(self):
        # Add an untracked working-tree test file too to verify pr-check picks it up.
        _write(self.repo / "packages/shared/src/untracked.test.ts", "export {};\n")

        self._set_state({
            "failing_files": [
                "server/src/__tests__/b.test.ts",
                "tests/runner-e2e/d.test.ts",
                "tests/runner-e2e/e.node-test.ts",
                "packages/plugins/sandbox-providers/custom/src/f.test.ts",
            ],
            "assertion_failing_files": [
                "packages/shared/src/c.test.ts",
            ],
        })

        res = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertEqual(res.returncode, 1, res.stderr)
        self.assertIn("Run: .xlab/dev.sh retry-failed", res.stderr)

        # Verify merged JSON was captured.
        vitest_json = json.loads((self.repo / ".xlab/.cache/last-vitest.json").read_text(encoding="utf-8"))
        self.assertFalse(vitest_json["success"])
        recorded_rels = {entry["relativePath"] for entry in vitest_json["testResults"]}
        self.assertIn("packages/shared/src/untracked.test.ts", recorded_rels)
        self.assertIn("server/src/__tests__/a.test.ts", recorded_rels)

        # Verify exact deduped, sorted failed-tests.txt (excluding passing files).
        failed_txt = (self.repo / ".xlab/.cache/failed-tests.txt").read_text(encoding="utf-8").splitlines()
        self.assertEqual(
            failed_txt,
            [
                "packages/plugins/sandbox-providers/custom/src/f.test.ts",
                "packages/shared/src/c.test.ts",
                "server/src/__tests__/b.test.ts",
                "tests/runner-e2e/d.test.ts",
                "tests/runner-e2e/e.node-test.ts",
            ],
        )
        self.assertFalse((self.repo / ".xlab/.cache/pr-check.passed").exists())

        # Remove untracked file so the final clean pr-check can stamp HEAD.
        (self.repo / "packages/shared/src/untracked.test.ts").unlink()

        # First retry-failed: fix b, c, e; leave d and f failing.
        self.log_file.unlink()
        self._set_state({
            "failing_files": [
                "tests/runner-e2e/d.test.ts",
                "packages/plugins/sandbox-providers/custom/src/f.test.ts",
            ],
        })
        retry1 = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "retry-failed"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertEqual(retry1.returncode, 1, retry1.stderr)
        # Ensure passing file a.test.ts was NOT re-run during retry-failed.
        calls = self._read_calls()
        all_args = [arg for c in calls for arg in c["args"]]
        self.assertNotIn("server/src/__tests__/a.test.ts", all_args)
        self.assertIn("server/src/__tests__/b.test.ts", all_args)

        # failed-tests.txt must have pruned b, c, e and kept only d and f.
        failed_after_1 = (self.repo / ".xlab/.cache/failed-tests.txt").read_text(encoding="utf-8").splitlines()
        self.assertEqual(
            failed_after_1,
            [
                "packages/plugins/sandbox-providers/custom/src/f.test.ts",
                "tests/runner-e2e/d.test.ts",
            ],
        )

        # Second retry-failed: all remaining pass, and extra vitest args are forwarded.
        self.log_file.unlink()
        self._set_state({"failing_files": []})
        retry2 = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "retry-failed", "--", "-t", "smoke"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertEqual(retry2.returncode, 0, retry2.stderr)
        self.assertIn(".xlab/dev.sh pr-check", retry2.stderr)
        self.assertFalse((self.repo / ".xlab/.cache/failed-tests.txt").exists())

        calls2 = self._read_calls()
        vitest_calls2 = [c["args"] for c in calls2 if c["tool"] == "pnpm" and "vitest" in c["args"]]
        self.assertEqual(len(vitest_calls2), 2)  # runner-e2e + standalone custom
        for cargs in vitest_calls2:
            self.assertIn("-t", cargs)
            self.assertIn("smoke", cargs)

        # Final clean pr-check passes and writes pr-check.passed with HEAD SHA.
        final = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertEqual(final.returncode, 0, final.stderr)
        stamp = (self.repo / ".xlab/.cache/pr-check.passed").read_text(encoding="utf-8").strip().split()
        self.assertEqual(stamp[0], _git(self.repo, "rev-parse", "HEAD").stdout.strip())

    def test_retry_failed_missing_or_empty_exits_zero(self):
        cache = self.repo / ".xlab/.cache"
        res_missing = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "retry-failed"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertEqual(res_missing.returncode, 0, res_missing.stderr)
        self.assertIn(".xlab/dev.sh pr-check", res_missing.stderr)

        cache.mkdir(parents=True, exist_ok=True)
        (cache / "failed-tests.txt").write_text("", encoding="utf-8")
        res_empty = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "retry-failed"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertEqual(res_empty.returncode, 0, res_empty.stderr)
        self.assertIn(".xlab/dev.sh pr-check", res_empty.stderr)

    def test_corrupt_vitest_json_falls_back_to_bucket_files(self):
        self._set_state({
            "corrupt_json_for": ["server/src/__tests__/b.test.ts"],
        })
        res = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertEqual(res.returncode, 1, res.stderr)
        failed_txt = (self.repo / ".xlab/.cache/failed-tests.txt").read_text(encoding="utf-8").splitlines()
        # Both server bucket files are preserved conservatively when JSON is corrupt.
        self.assertEqual(
            failed_txt,
            [
                "server/src/__tests__/a.test.ts",
                "server/src/__tests__/b.test.ts",
            ],
        )

    def test_scripts_node_test_runs_scoped_without_workspace_builds_and_supports_retry(self):
        # Fresh repo with only a scripts/ helper and its node:test suite changed.
        with tempfile.TemporaryDirectory() as tmp:
            repo = _create_sandbox_repo(pathlib.Path(tmp) / "repo")
            bin_dir = pathlib.Path(tmp) / "bin"
            log_file = pathlib.Path(tmp) / "calls.jsonl"
            state_file = pathlib.Path(tmp) / "state.json"
            _install_mock_toolchain(bin_dir, log_file, state_file)
            env = _base_env(bin_dir)

            _write(repo / "scripts/setup-paperclip-worktree.sh", "#!/usr/bin/env bash\nexit 0\n", executable=True)
            _write(
                repo / "scripts/__tests__/provision-worktree-self-heal.test.mjs",
                'import test from "node:test";\ntest("ok", () => {});\n',
            )
            _write(
                repo / ".xlab/patches/worktree-script.md",
                "# Worktree script\n\n- Branch: `feat/test-branch`\n- Disposition: keep-minimal\n- Upstream status: Not yet offered\n\nFixture.\n",
            )
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "fix: worktree script and node test")

            state_file.write_text(
                json.dumps({"failing_files": ["scripts/__tests__/provision-worktree-self-heal.test.mjs"]}),
                encoding="utf-8",
            )
            fail_res = subprocess.run(
                [str(repo / ".xlab/dev.sh"), "pr-check"],
                cwd=repo,
                capture_output=True,
                text=True,
                env=env,
            )
            self.assertEqual(fail_res.returncode, 1, fail_res.stderr)
            self.assertIn("mode=scoped", fail_res.stderr)
            self.assertIn("typecheck=0/", fail_res.stderr)
            self.assertIn("build=0/", fail_res.stderr)
            self.assertIn("runner_rust=no", fail_res.stderr)

            calls = [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines() if line.strip()]
            self.assertFalse(any(c["tool"] == "pnpm" and "typecheck" in c["args"] for c in calls))
            self.assertFalse(any(c["tool"] == "pnpm" and "build" in c["args"] for c in calls))
            self.assertFalse(any(c["tool"] == "pnpm" and "vitest" in c["args"] for c in calls))
            node_test_calls = [
                c["args"] for c in calls
                if c["tool"] == "node" and c["args"][:1] == ["scripts/ci-profile/node-test.mjs"]
            ]
            self.assertEqual(
                node_test_calls,
                [["scripts/ci-profile/node-test.mjs", "scripts/__tests__/provision-worktree-self-heal.test.mjs"]],
            )
            failed_txt = (repo / ".xlab/.cache/failed-tests.txt").read_text(encoding="utf-8").splitlines()
            self.assertEqual(failed_txt, ["scripts/__tests__/provision-worktree-self-heal.test.mjs"])

            # Clear failure and confirm retry-failed and clean pr-check pass.
            state_file.write_text(json.dumps({"failing_files": []}), encoding="utf-8")
            retry_res = subprocess.run(
                [str(repo / ".xlab/dev.sh"), "retry-failed"],
                cwd=repo,
                capture_output=True,
                text=True,
                env=env,
            )
            self.assertEqual(retry_res.returncode, 0, retry_res.stderr)
            ok_res = subprocess.run(
                [str(repo / ".xlab/dev.sh"), "pr-check"],
                cwd=repo,
                capture_output=True,
                text=True,
                env=env,
            )
            self.assertEqual(ok_res.returncode, 0, ok_res.stderr)
            self.assertTrue((repo / ".xlab/.cache/pr-check.passed").is_file())

    def test_source_only_mapped_scripts_select_and_route_node_tests_without_builds(self):
        # Commit source scripts, their node:test suites, and ci-test-map.txt on
        # the base branch so feature branches touch ONLY the source file.
        for source, mapped_tests, map_rule in (
            (
                "scripts/ci/vitest-selection-graph.mjs",
                [
                    "scripts/ci/test-selection-inputs.test.mjs",
                    "scripts/ci/test-selection.integration.test.mjs",
                ],
                "scripts/ci/vitest-selection-graph.mjs -> scripts/ci/test-selection-inputs.test.mjs scripts/ci/test-selection.integration.test.mjs\n",
            ),
            (
                "scripts/ci/select-tests.mjs",
                ["scripts/ci/test-selection.integration.test.mjs"],
                "scripts/ci/select-tests.mjs -> scripts/ci/test-selection.integration.test.mjs\n",
            ),
            (
                "scripts/setup-paperclip-worktree.sh",
                ["scripts/__tests__/provision-worktree-self-heal.test.mjs"],
                "scripts/setup-paperclip-worktree.sh -> scripts/__tests__/provision-worktree-self-heal.test.mjs\n",
            ),
        ):
            with self.subTest(source=source), tempfile.TemporaryDirectory() as tmp:
                repo = _create_sandbox_repo(pathlib.Path(tmp) / "repo")
                bin_dir = pathlib.Path(tmp) / "bin"
                log_file = pathlib.Path(tmp) / "calls.jsonl"
                state_file = pathlib.Path(tmp) / "state.json"
                _install_mock_toolchain(bin_dir, log_file, state_file)
                env = _base_env(bin_dir)

                # Seed source + tests + map on base branch `xlab`.
                _git(repo, "checkout", "xlab")
                _write(repo / source, "// initial\n", executable=source.endswith(".sh"))
                for test_path in mapped_tests:
                    _write(repo / test_path, 'import test from "node:test";\ntest("ok", () => {});\n')
                _write(repo / ".xlab/ci-test-map.txt", map_rule)
                _git(repo, "add", ".")
                _git(repo, "commit", "-m", "chore: seed script and mapped node tests")
                _git(repo, "update-ref", "refs/remotes/origin/xlab", "HEAD")

                # Feature branch edits ONLY the source file (no test file edits).
                _git(repo, "checkout", "-B", "feat/source-only-script")
                _write(repo / source, "// updated\n", executable=source.endswith(".sh"))
                _write(
                    repo / ".xlab/patches/source-only-script.md",
                    "# Source-only script\n\n- Branch: `feat/source-only-script`\n- Disposition: keep-minimal\n- Upstream status: Not yet offered\n\nFixture.\n",
                )
                _git(repo, "add", ".")
                _git(repo, "commit", "-m", "fix: source-only script edit")

                res = subprocess.run(
                    [str(repo / ".xlab/dev.sh"), "pr-check"],
                    cwd=repo,
                    capture_output=True,
                    text=True,
                    env=env,
                )
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertIn("mode=scoped", res.stderr)
                self.assertIn("typecheck=0/", res.stderr)
                self.assertIn("build=0/", res.stderr)
                self.assertIn("runner_rust=no", res.stderr)

                calls = [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines() if line.strip()]
                self.assertFalse(any(c["tool"] == "pnpm" and "typecheck" in c["args"] for c in calls))
                self.assertFalse(any(c["tool"] == "pnpm" and "build" in c["args"] for c in calls))
                self.assertFalse(any(c["tool"] == "pnpm" and "vitest" in c["args"] for c in calls))
                node_test_calls = [
                    c["args"] for c in calls
                    if c["tool"] == "node" and c["args"][:1] == ["scripts/ci-profile/node-test.mjs"]
                ]
                self.assertEqual(
                    node_test_calls,
                    [["scripts/ci-profile/node-test.mjs", t] for t in sorted(mapped_tests)],
                )
                self.assertTrue((repo / ".xlab/.cache/pr-check.passed").is_file())


class PrePushHookAndInstallTest(unittest.TestCase):
    def setUp(self):
        self.repo = _create_sandbox_repo(gitfixture.fixture_dir(self) / "repo")
        _write(self.repo / ".xlab/doc.md", "# change\n")
        _git(self.repo, "add", ".xlab/doc.md")
        _git(self.repo, "commit", "-m", "feat: regular commit")
        self.head = _git(self.repo, "rev-parse", "HEAD").stdout.strip()
        self.env = gitfixture.git_env(os.environ)
        self.env["FORK_GUARD_NO_FETCH"] = "1"

    def _run_hook(self, stdin_text=None, extra_env=None):
        env = self.env.copy()
        if extra_env:
            env.update(extra_env)
        if stdin_text is None:
            stdin_text = f"refs/heads/feat/test-branch {self.head} refs/heads/feat/test-branch {'0' * 40}\n"
        return subprocess.run(
            [str(self.repo / ".xlab/pre-push-hook.sh"), "origin", "https://example.invalid/repo.git"],
            cwd=self.repo,
            input=stdin_text,
            capture_output=True,
            text=True,
            env=env,
        )

    def test_fixture_commits_and_hooks_disable_background_maintenance(self):
        # Exercise the environments used by both the setup commits and the hook.
        # A detached maintenance process can still write .git during cleanup.
        args = ("config", "--bool", "--get", "maintenance.auto")
        setup = _git(self.repo, *args, check=False)
        hook = subprocess.run([REAL_GIT, *args], cwd=self.repo, env=self.env,
                              capture_output=True, text=True)
        for caller, result in (("setup", setup), ("hook", hook)):
            with self.subTest(caller=caller):
                self.assertEqual((result.returncode, result.stdout.strip()), (0, "false"))

    def test_blocks_without_stamp(self):
        res = self._run_hook()
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Run .xlab/dev.sh pr-check before pushing, or ALLOW_WIP_PUSH=1 for wip commits", res.stderr)

    def test_blocks_with_stale_stamp(self):
        stamp = self.repo / ".xlab/.cache/pr-check.passed"
        stamp.parent.mkdir(parents=True, exist_ok=True)
        stamp.write_text("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef 2026-12-05T00:00:00Z\n", encoding="utf-8")
        res = self._run_hook()
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Run .xlab/dev.sh pr-check before pushing, or ALLOW_WIP_PUSH=1 for wip commits", res.stderr)

    def test_allows_with_matching_sha_stamp(self):
        stamp = self.repo / ".xlab/.cache/pr-check.passed"
        stamp.parent.mkdir(parents=True, exist_ok=True)
        stamp.write_text(f"{self.head} 2026-12-05T00:00:00Z\n", encoding="utf-8")
        res = self._run_hook()
        self.assertEqual(res.returncode, 0, res.stderr)

    def test_blocks_when_fork_guard_fails_even_with_matching_stamp(self):
        _write(self.repo / "README.md", "# unrecorded change\n")
        _git(self.repo, "add", "README.md")
        _git(self.repo, "commit", "-m", "docs: missing patch file")
        new_head = _git(self.repo, "rev-parse", "HEAD").stdout.strip()
        stamp = self.repo / ".xlab/.cache/pr-check.passed"
        stamp.parent.mkdir(parents=True, exist_ok=True)
        stamp.write_text(f"{new_head} 2026-12-05T00:00:00Z\n", encoding="utf-8")

        res = self._run_hook(
            stdin_text=f"refs/heads/feat/test-branch {new_head} refs/heads/feat/test-branch {'0' * 40}\n"
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("fork-guard failed", res.stderr)

    def test_allows_wip_paren_commit_without_stamp(self):
        _write(self.repo / ".xlab/wip1.md", "wip\n")
        _git(self.repo, "add", ".xlab/wip1.md")
        _git(self.repo, "commit", "-m", "wip(app-3472): save progress")
        wip_head = _git(self.repo, "rev-parse", "HEAD").stdout.strip()
        res = self._run_hook(
            stdin_text=f"refs/heads/feat/test-branch {wip_head} refs/heads/feat/test-branch {'0' * 40}\n"
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("skipping gate for WIP commit", res.stderr)

    def test_allows_wip_colon_commit_without_stamp(self):
        _write(self.repo / ".xlab/wip2.md", "wip\n")
        _git(self.repo, "add", ".xlab/wip2.md")
        _git(self.repo, "commit", "-m", "wip: checkpoint")
        wip_head = _git(self.repo, "rev-parse", "HEAD").stdout.strip()
        res = self._run_hook(
            stdin_text=f"refs/heads/feat/test-branch {wip_head} refs/heads/feat/test-branch {'0' * 40}\n"
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("skipping gate for WIP commit", res.stderr)

    def test_allows_with_allow_wip_push_env(self):
        res = self._run_hook(extra_env={"ALLOW_WIP_PUSH": "1"})
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("ALLOW_WIP_PUSH=1", res.stderr)

    def test_allows_branch_deletion_without_stamp(self):
        res = self._run_hook(
            stdin_text=f"(delete) {'0' * 40} refs/heads/old-branch {self.head}\n"
        )
        self.assertEqual(res.returncode, 0, res.stderr)

    def test_install_hooks_backs_up_existing_and_is_idempotent(self):
        hook_path = pathlib.Path(
            _git(self.repo, "rev-parse", "--git-path", "hooks/pre-push").stdout.strip()
        )
        if not hook_path.is_absolute():
            hook_path = self.repo / hook_path
        _write(hook_path, "#!/usr/bin/env bash\necho custom hook\n", executable=True)

        res1 = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "install-hooks"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertEqual(res1.returncode, 0, res1.stderr)
        backup = pathlib.Path(f"{hook_path}.pre-xlab.bak")
        self.assertTrue(backup.is_file())
        self.assertIn("custom hook", backup.read_text(encoding="utf-8"))
        self.assertIn("xlab-pre-push-hook", hook_path.read_text(encoding="utf-8"))

        # Second install must NOT overwrite the backup or create a second backup.
        res2 = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "install-hooks"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertEqual(res2.returncode, 0, res2.stderr)
        backups = list(hook_path.parent.glob("pre-push.pre-xlab*.bak"))
        self.assertEqual(len(backups), 1)


class PlannedBuildGateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = _create_sandbox_repo(pathlib.Path(self.tmp.name) / "repo")
        self.bin_dir = pathlib.Path(self.tmp.name) / "bin"
        self.log_file = pathlib.Path(self.tmp.name) / "calls.jsonl"
        self.state_file = pathlib.Path(self.tmp.name) / "state.json"
        _install_mock_toolchain(self.bin_dir, self.log_file, self.state_file)
        self.env = _base_env(self.bin_dir)

    def tearDown(self):
        self.tmp.cleanup()

    def _set_state(self, data):
        self.state_file.write_text(json.dumps(data), encoding="utf-8")

    def _read_calls(self):
        if not self.log_file.exists():
            return []
        return [json.loads(line) for line in self.log_file.read_text(encoding="utf-8").splitlines() if line.strip()]

    def _seed_stale_stamp(self):
        stamp = self.repo / ".xlab/.cache/pr-check.passed"
        stamp.parent.mkdir(parents=True, exist_ok=True)
        head = _git(self.repo, "rev-parse", "HEAD").stdout.strip()
        stamp.write_text(f"{head} 2026-12-05T00:00:00Z\n", encoding="utf-8")
        return stamp

    def test_build_failure_with_tests_selected_fails_and_clears_stamp(self):
        _write(self.repo / "packages/shared/src/lib.ts", "export const x = 1;\n")
        _write(self.repo / "packages/shared/src/lib.test.ts", "export {};\n")
        _write(
            self.repo / ".xlab/patches/shared-change.md",
            "# Shared change\n\n- Branch: `feat/test-branch`\n- Disposition: keep-minimal\n- Upstream status: Not yet offered\n\nFixture.\n",
        )
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "feat: shared change with test")
        stamp = self._seed_stale_stamp()

        self._set_state({"fail_builds": ["@paperclipai/shared"]})
        res = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("pr-check FAILED during planned build", res.stderr)
        self.assertFalse(stamp.exists(), "stale stamp must be removed when build fails")

        calls = self._read_calls()
        build_calls = [c for c in calls if c["tool"] == "pnpm" and "build" in c["args"]]
        self.assertTrue(build_calls, "planned build must run")
        self.assertTrue(any(c["emit_only"] == "1" for c in build_calls))
        vitest_calls = [c for c in calls if c["tool"] == "pnpm" and "vitest" in c["args"]]
        self.assertEqual(vitest_calls, [], "vitest must not run after build failure")

    def test_build_failure_with_no_tests_selected_fails_and_clears_stamp(self):
        _write(self.repo / "packages/shared/src/only-src.ts", "export const y = 2;\n")
        _write(
            self.repo / ".xlab/patches/src-only.md",
            "# Src-only change\n\n- Branch: `feat/test-branch`\n- Disposition: keep-minimal\n- Upstream status: Not yet offered\n\nFixture.\n",
        )
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "feat: shared src without tests")
        stamp = self._seed_stale_stamp()

        self._set_state({"fail_builds": ["@paperclipai/shared"]})
        res = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("pr-check FAILED during planned build", res.stderr)
        self.assertFalse(stamp.exists(), "must not leave passing stamp when build fails with 0 tests")

        # When build succeeds, pr-check with 0 tests stamps HEAD.
        self._set_state({})
        ok = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertTrue(stamp.exists())

    def test_server_fast_build_cmd_used_when_runner_rust_unchanged(self):
        # Configure server/package.json with the upstream prepare:runner-vendor prefix.
        _write(
            self.repo / "server/package.json",
            json.dumps({
                "name": "@paperclipai/server",
                "dependencies": {"@paperclipai/shared": "workspace:*"},
                "scripts": {
                    "typecheck": "echo ok",
                    "build": "pnpm run prepare:runner-vendor && test \"$PAPERCLIP_TSC_EMIT_ONLY\" = 1 && test ! -f .fail-server-build",
                },
            }) + "\n",
        )
        _write(self.repo / "server/src/index.ts", "export const ok = true;\n")
        _write(
            self.repo / ".xlab/patches/server-fast.md",
            "# Server fast build\n\n- Branch: `feat/test-branch`\n- Disposition: keep-minimal\n- Upstream status: Not yet offered\n\nFixture.\n",
        )
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "feat: server change")

        # Fail the server fast build command via sentinel file.
        sentinel = self.repo / "server/.fail-server-build"
        sentinel.write_text("fail\n", encoding="utf-8")
        res_fail = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertNotEqual(res_fail.returncode, 0)
        self.assertIn("build @paperclipai/server (runner rust unchanged)", res_fail.stderr)
        self.assertFalse((self.repo / ".xlab/.cache/pr-check.passed").exists())

        # Remove sentinel: fast build passes cleanly without running prepare:runner-vendor.
        sentinel.unlink()
        res_ok = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertEqual(res_ok.returncode, 0, res_ok.stderr)
        self.assertTrue((self.repo / ".xlab/.cache/pr-check.passed").exists())

    def test_standalone_and_full_mode_builds_gate_stamp(self):
        # 1. Standalone package build failure blocks stamp.
        _write(self.repo / "packages/plugins/sandbox-providers/custom/src/index.ts", "export const a = 1;\n")
        _write(
            self.repo / ".xlab/patches/standalone-build.md",
            "# Standalone build\n\n- Branch: `feat/test-branch`\n- Disposition: keep-minimal\n- Upstream status: Not yet offered\n\nFixture.\n",
        )
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "feat: standalone change")

        self._set_state({"fail_builds": ["packages/plugins/sandbox-providers/custom"]})
        res_sa = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertNotEqual(res_sa.returncode, 0)
        self.assertFalse((self.repo / ".xlab/.cache/pr-check.passed").exists())

        # 2. Full-mode (root package.json changed) runs `pnpm -r ... build` with PAPERCLIP_TSC_EMIT_ONLY=1.
        _write(
            self.repo / "package.json",
            json.dumps({"name": "paperclip-test", "private": True, "version": "0.0.1"}) + "\n",
        )
        _git(self.repo, "add", "package.json")
        _git(self.repo, "commit", "-m", "chore: bump root manifest")
        self.log_file.unlink(missing_ok=True)
        self._set_state({"fail_builds": ["-r"]})
        res_full = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertNotEqual(res_full.returncode, 0)
        self.assertFalse((self.repo / ".xlab/.cache/pr-check.passed").exists())
        calls = self._read_calls()
        full_builds = [c for c in calls if c["tool"] == "pnpm" and "-r" in c["args"] and "build" in c["args"]]
        self.assertTrue(full_builds, "full mode must run pnpm -r build")
        self.assertTrue(all(c["emit_only"] == "1" for c in full_builds))


class FastServerTypecheckAndCacheHookTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = _create_sandbox_repo(pathlib.Path(self.tmp.name) / "repo")
        self.bin_dir = pathlib.Path(self.tmp.name) / "bin"
        self.log_file = pathlib.Path(self.tmp.name) / "calls.jsonl"
        self.state_file = pathlib.Path(self.tmp.name) / "state.json"
        _install_mock_toolchain(self.bin_dir, self.log_file, self.state_file)
        self.env = _base_env(self.bin_dir)

    def tearDown(self):
        self.tmp.cleanup()

    def _read_calls(self):
        if not self.log_file.exists():
            return []
        return [json.loads(line) for line in self.log_file.read_text(encoding="utf-8").splitlines() if line.strip()]

    def test_resolve_typecheck_low_memory_thresholds_and_overrides(self):
        import dev_loop

        # Explicit caller setting always wins.
        self.assertEqual(
            dev_loop.resolve_typecheck_low_memory({"PAPERCLIP_TYPECHECK_LOW_MEMORY": "1"}, memory_limit=None),
            ("1", False),
        )
        self.assertEqual(
            dev_loop.resolve_typecheck_low_memory({"PAPERCLIP_TYPECHECK_LOW_MEMORY": "0"}, memory_limit=4 * 1024 ** 3),
            ("0", True),
        )
        # Below 10 GiB (e.g. 8 GiB sandbox) stays single-threaded.
        self.assertEqual(
            dev_loop.resolve_typecheck_low_memory({}, memory_limit=8 * 1024 ** 3),
            ("1", False),
        )
        # 12 GiB sandbox and unlimited workstations use --checkers 2.
        self.assertEqual(
            dev_loop.resolve_typecheck_low_memory({}, memory_limit=12 * 1024 ** 3),
            ("0", True),
        )
        self.assertEqual(
            dev_loop.resolve_typecheck_low_memory({}, memory_limit=None),
            ("0", True),
        )

    def test_pr_check_skips_duplicate_runner_build_and_wires_typecheck_cache(self):
        # Add plugin-sdk and paperclip-runner workspace packages so server
        # triggers needs_plugin_sdk_deps and needs_runner_ts_deps in scoped mode.
        _git(self.repo, "checkout", "xlab")
        _write(
            self.repo / "packages/plugins/sdk/package.json",
            json.dumps({"name": "@paperclipai/plugin-sdk", "scripts": {"typecheck": "echo ok", "build": "echo ok"}}) + "\n",
        )
        _write(
            self.repo / "packages/paperclip-runner/package.json",
            json.dumps({"name": "@paperclipai/paperclip-runner", "scripts": {"build:typescript": "echo ok", "typecheck:typescript": "echo ok", "typecheck": "echo ok", "build": "echo ok"}}) + "\n",
        )
        _write(
            self.repo / "pnpm-workspace.yaml",
            'packages:\n  - "server"\n  - "packages/*"\n  - "packages/plugins/*"\n  - "!packages/plugins/sandbox-providers/**"\n',
        )
        _write(
            self.repo / "server/package.json",
            json.dumps({
                "name": "@paperclipai/server",
                "dependencies": {
                    "@paperclipai/shared": "workspace:*",
                    "@paperclipai/plugin-sdk": "workspace:*",
                },
                "devDependencies": {
                    "@paperclipai/paperclip-runner": "workspace:*",
                },
                "scripts": {
                    "typecheck": "pnpm --filter @paperclipai/paperclip-runner run build:typescript && pnpm --filter @paperclipai/plugin-sdk ensure-build-deps && node scripts/typecheck-layers.mjs",
                    "build": "echo ok",
                },
            }) + "\n",
        )
        # Stub .xlab/typecheck_cache.sh to record restore/save invocations in calls.jsonl.
        _write(
            self.repo / ".xlab/typecheck_cache.sh",
            textwrap.dedent(f"""\
                #!/usr/bin/env python3
                import json, pathlib, sys
                with pathlib.Path({str(self.log_file)!r}).open("a", encoding="utf-8") as fh:
                    fh.write(json.dumps({{"tool": "typecheck_cache", "args": sys.argv[1:]}}) + "\\n")
            """),
            executable=True,
        )
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "chore: seed server deps and typecheck prefix")
        base_sha = _git(self.repo, "rev-parse", "HEAD").stdout.strip()
        _git(self.repo, "update-ref", "refs/remotes/origin/xlab", "HEAD")

        # Server-only change on feature branch.
        _git(self.repo, "checkout", "-B", "feat/server-only")
        _write(self.repo / "server/src/app.ts", "export const ok = true;\n")
        _write(
            self.repo / ".xlab/patches/server-tc-fast.md",
            "# Server fast typecheck\n\n- Branch: `feat/server-only`\n- Disposition: keep-minimal\n- Upstream status: Not yet offered\n\nFixture.\n",
        )
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "feat: server change")

        # 1) With PAPERCLIP_TYPECHECK_LOW_MEMORY=0: uses fast typecheck-layers.mjs --checkers 2,
        # runs runner build:typescript exactly once (prep only), and runs restore before + save after.
        env_fast = {**self.env, "PAPERCLIP_TYPECHECK_LOW_MEMORY": "0"}
        res = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=env_fast,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        calls = self._read_calls()
        runner_builds = [
            c for c in calls
            if c["tool"] == "pnpm" and "@paperclipai/paperclip-runner" in c["args"] and "build:typescript" in c["args"]
        ]
        self.assertEqual(len(runner_builds), 1, f"expected 1 runner build:typescript, got {runner_builds}")
        server_pnpm_tc = [
            c for c in calls
            if c["tool"] == "pnpm" and "@paperclipai/server" in c["args"] and "typecheck" in c["args"]
        ]
        self.assertEqual(server_pnpm_tc, [], "must bypass server pnpm typecheck wrapper when prep already ran")
        layer_calls = [
            c for c in calls
            if c["tool"] == "node" and c["args"][:1] == ["scripts/typecheck-layers.mjs"]
        ]
        self.assertEqual(layer_calls, [{"tool": "node", "args": ["scripts/typecheck-layers.mjs", "--checkers", "2"]}])

        tc_cache_calls = [c["args"] for c in calls if c["tool"] == "typecheck_cache"]
        self.assertEqual(
            tc_cache_calls,
            [
                ["restore", "--fallback-ok", "--base", base_sha],
                ["save", "--fallback-ok", "--base", base_sha],
            ],
        )

        # 2) With PAPERCLIP_TYPECHECK_LOW_MEMORY=1: still skips duplicate runner build,
        # but omits --checkers 2 so single-threaded mode is preserved.
        self.log_file.unlink()
        env_low = {**self.env, "PAPERCLIP_TYPECHECK_LOW_MEMORY": "1"}
        res_low = subprocess.run(
            [str(self.repo / ".xlab/dev.sh"), "pr-check"],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=env_low,
        )
        self.assertEqual(res_low.returncode, 0, res_low.stderr)
        calls_low = self._read_calls()
        layer_calls_low = [
            c["args"] for c in calls_low
            if c["tool"] == "node" and c["args"][:1] == ["scripts/typecheck-layers.mjs"]
        ]
        self.assertEqual(layer_calls_low, [["scripts/typecheck-layers.mjs"]])


class TmpdirPreservationTest(unittest.TestCase):
    def test_restores_outer_tmpdir_and_cleans_empty_nix_shell_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = _create_sandbox_repo(pathlib.Path(tmp) / "repo")
            outer_tmp = pathlib.Path(tmp) / "outer-tmp"
            nix_tmp = pathlib.Path(tmp) / "nix-shell.fake"
            outer_tmp.mkdir()
            nix_tmp.mkdir()

            env = gitfixture.git_env(os.environ)
            env["XLAB_DEV_OUTER_TMPDIR"] = str(outer_tmp)
            env["TMPDIR"] = str(nix_tmp)
            env["FORK_GUARD_NO_FETCH"] = "1"

            # Running --help triggers the top-level TMPDIR restoration cleanly.
            res = subprocess.run(
                [str(repo / ".xlab/dev.sh"), "--help"],
                cwd=repo,
                capture_output=True,
                text=True,
                env=env,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertIn("pr-check", res.stdout)
            self.assertIn("retry-failed", res.stdout)
            self.assertIn("install-hooks", res.stdout)
            self.assertFalse(nix_tmp.exists(), "empty per-call nix TMPDIR should be removed")


class RootNodeTestRoutingTest(unittest.TestCase):
    def test_dev_loop_routes_root_node_tests_separately_from_workspace(self):
        import dev_loop

        with tempfile.TemporaryDirectory() as tmp:
            repo = _create_sandbox_repo(pathlib.Path(tmp) / "repo")
            _write(
                repo / "scripts/__tests__/root-node.test.mjs",
                'import test from "node:test";\ntest("ok", () => {});\n',
            )
            _write(
                repo / "tools/__tests__/root-node.test.mjs",
                'import test from "node:test";\ntest("ok", () => {});\n',
            )
            _write(
                repo / "scripts/__tests__/root-vitest.test.ts",
                'import { test } from "vitest";\ntest("ok", () => {});\n',
            )
            _write(
                repo / "packages/shared/src/pkg-node.test.mjs",
                'import test from "node:test";\ntest("ok", () => {});\n',
            )

            routed = dev_loop.route_tests(
                [
                    "scripts/__tests__/root-node.test.mjs",
                    "tools/__tests__/root-node.test.mjs",
                    "scripts/__tests__/root-vitest.test.ts",
                    "packages/shared/src/pkg-node.test.mjs",
                ],
                repo_root=repo,
            )
            self.assertEqual(routed["script_node"], ["scripts/__tests__/root-node.test.mjs"])
            self.assertEqual(routed["root_node"], ["tools/__tests__/root-node.test.mjs"])
            self.assertEqual(
                routed["workspace"],
                [
                    "scripts/__tests__/root-vitest.test.ts",
                    "packages/shared/src/pkg-node.test.mjs",
                ],
            )
            self.assertEqual(routed["server"], [])

    def test_ci_sh_partitions_shards_and_propagates_root_node_test_failures(self):
        ci_sh = (HERE / "ci.sh").read_text(encoding="utf-8")

        def extract_fn(name):
            marker = f"{name}() {{"
            start = ci_sh.index(marker)
            depth = 0
            for idx in range(start, len(ci_sh)):
                ch = ci_sh[idx]
                if ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                    if depth == 0:
                        return ci_sh[start : idx + 1]
            raise AssertionError(f"unterminated function {name}")

        fns = "\n\n".join(
            extract_fn(fn)
            for fn in (
                "run_step_logged",
                "shard_array",
                "partition_changed_tests",
                "run_changed_vitest_suites",
            )
        )

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            _write(
                root / "scripts/__tests__/provision.test.mjs",
                'import test from "node:test";\ntest("ok", () => {});\n',
            )
            _write(
                root / "tools/__tests__/root-check.test.mjs",
                'import test from "node:test";\ntest("ok", () => {});\n',
            )
            _write(root / "packages/shared/package.json", '{"name":"@paperclipai/shared"}\n')
            _write(
                root / "packages/shared/src/pkg-node.test.mjs",
                'import test from "node:test";\ntest("ok", () => {});\n',
            )
            digest_dir = root / "digest"
            digest_dir.mkdir()
            fake_bin = root / "bin"
            fake_bin.mkdir()
            _write(
                fake_bin / "pnpm",
                '#!/usr/bin/env bash\n'
                'if [ "$1" = "m" ] && [ "$2" = "ls" ]; then\n'
                '  printf \'[{"path":"%s/packages/shared"}]\\n\' "$PWD"\n'
                '  exit 0\n'
                'fi\n'
                'exit 0\n',
                executable=True,
            )
            _write(
                fake_bin / "node",
                '#!/usr/bin/env bash\n'
                'printf "NODE:%s\\n" "$*"\n'
                'exit "${FAKE_NODE_EXIT:-0}"\n',
                executable=True,
            )
            harness = textwrap.dedent(f"""\
                #!/usr/bin/env bash
                set -euo pipefail
                export PATH="{fake_bin}:$PATH"
                digest_dir="{digest_dir}"
                as_test_user=()
                vitest_retry=()
                ci_current_step=""
                ci_failed_step=""
                ci_failed_code=0
                ci_failed_logs=()
                declare -A standalone_installed=()
                declare -A standalone_tests=()
                {fns}
                tests=("scripts/__tests__/provision.test.mjs" "tools/__tests__/root-check.test.mjs" "packages/shared/src/pkg-node.test.mjs")

                # Shard 1/2 keeps script_node_tests and root_node_tests.
                shard_total=2
                shard_index=1
                partition_changed_tests
                printf "SHARD1_SCRIPT=%s\\n" "${{script_node_tests[*]}}"
                printf "SHARD1_ROOT=%s\\n" "${{root_node_tests[*]}}"
                printf "SHARD1_WS=%s\\n" "${{other_workspace_tests[*]}}"

                # Shard 2/2 clears script_node_tests and root_node_tests so they only run once.
                shard_total=2
                shard_index=2
                partition_changed_tests
                printf "SHARD2_SCRIPT=%s\\n" "${{script_node_tests[*]}}"
                printf "SHARD2_ROOT=%s\\n" "${{root_node_tests[*]}}"

                # Single-shard execution runs node scripts/ci-profile/node-test.mjs and propagates failures.
                tests=("scripts/__tests__/provision.test.mjs")
                shard_total=1
                shard_index=1
                partition_changed_tests
                FAKE_NODE_EXIT=0 run_changed_vitest_suites
                rc=0
                FAKE_NODE_EXIT=17 run_changed_vitest_suites || rc=$?
                printf "SCRIPT_FAIL_RC=%s\\n" "$rc"
                printf "SCRIPT_FAIL_LOGS=%s\\n" "${{ci_failed_logs[*]}}"

                ci_failed_logs=()
                tests=("tools/__tests__/root-check.test.mjs")
                shard_total=1
                shard_index=1
                partition_changed_tests
                FAKE_NODE_EXIT=0 run_changed_vitest_suites
                rc=0
                FAKE_NODE_EXIT=19 run_changed_vitest_suites || rc=$?
                printf "ROOT_FAIL_RC=%s\\n" "$rc"
                printf "ROOT_FAIL_LOGS=%s\\n" "${{ci_failed_logs[*]}}"
            """)
            res = subprocess.run(
                ["bash", "-c", harness],
                cwd=root,
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
            self.assertIn("SHARD1_SCRIPT=scripts/__tests__/provision.test.mjs", res.stdout)
            self.assertIn("SHARD1_ROOT=tools/__tests__/root-check.test.mjs", res.stdout)
            self.assertIn("SHARD1_WS=packages/shared/src/pkg-node.test.mjs", res.stdout)
            self.assertIn("SHARD2_SCRIPT=\n", res.stdout)
            self.assertIn("SHARD2_ROOT=\n", res.stdout)
            self.assertIn("NODE:scripts/ci-profile/node-test.mjs scripts/__tests__/provision.test.mjs", res.stdout)
            self.assertIn("SCRIPT_FAIL_RC=17", res.stdout)
            self.assertIn(f"SCRIPT_FAIL_LOGS={digest_dir}/changed-scripts-node.log", res.stdout)
            self.assertIn("NODE:scripts/ci-profile/node-test.mjs tools/__tests__/root-check.test.mjs", res.stdout)
            self.assertIn("ROOT_FAIL_RC=19", res.stdout)
            self.assertIn(f"ROOT_FAIL_LOGS={digest_dir}/changed-root-node.log", res.stdout)


if __name__ == "__main__":
    unittest.main()

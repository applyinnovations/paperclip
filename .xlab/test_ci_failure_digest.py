"""Unit and behavioral shell-to-digest tests for .xlab/ci_failure_digest.py and .xlab/ci.sh."""

from __future__ import annotations

import io
import json
import os
import pathlib
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout

HERE = pathlib.Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import ci_failure_digest as digest
from xlab_test_git import real_git as real_git_binary


class CiFailureDigestTest(unittest.TestCase):
    def test_parses_vitest_json_and_formats_repro_command(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp) / "repo"
            ddir = pathlib.Path(tmp) / "digest"
            root.mkdir()
            ddir.mkdir()

            report = {
                "success": False,
                "testResults": [
                    {
                        "name": str(root / "server/src/__tests__/passing.test.ts"),
                        "status": "passed",
                        "assertionResults": [
                            {
                                "fullName": "passing ok",
                                "status": "passed",
                                "failureMessages": [],
                            }
                        ],
                    },
                    {
                        "name": str(root / "server/src/__tests__/issues.test.ts"),
                        "status": "failed",
                        "assertionResults": [
                            {
                                "ancestorTitles": ["issues"],
                                "title": "creates issue",
                                "fullName": "issues creates issue",
                                "status": "failed",
                                "failureMessages": [
                                    "\x1b[31mAssertionError: expected 500 to be 201\x1b[39m\n"
                                    "    at server/src/__tests__/issues.test.ts:42:17"
                                ],
                            },
                            {
                                "ancestorTitles": ["issues"],
                                "title": "lists issues",
                                "fullName": "",
                                "status": "failed",
                                "failureMessages": [
                                    "    at Object.check (foo.ts:1:1)\n"
                                    "Error: database connection refused"
                                ],
                            },
                        ],
                    },
                    {
                        "name": str(root / "packages/db/src/schema.test.ts"),
                        "status": "failed",
                        "message": "SyntaxError: Unexpected token '}' in schema.ts",
                        "assertionResults": [],
                    },
                ],
            }
            (ddir / "vitest-server.json").write_text(json.dumps(report), encoding="utf-8")

            failures = digest.collect_vitest_failures(ddir, repo_root=root)
            self.assertEqual(len(failures), 3)
            self.assertEqual(failures[0].file_path, "server/src/__tests__/issues.test.ts")
            self.assertEqual(failures[0].test_name, "issues creates issue")
            self.assertEqual(failures[0].error, "AssertionError: expected 500 to be 201")
            self.assertEqual(failures[1].test_name, "issues > lists issues")
            self.assertEqual(failures[1].error, "Error: database connection refused")
            self.assertEqual(failures[2].file_path, "packages/db/src/schema.test.ts")
            self.assertEqual(failures[2].test_name, "<suite error>")
            self.assertIn("SyntaxError: Unexpected token", failures[2].error)

            rendered = digest.format_digest(
                step="test server",
                exit_code=1,
                failures=failures,
            )
            self.assertLessEqual(len(rendered.encode("utf-8")), 4096)
            self.assertTrue(rendered.startswith("=== CI FAILURE DIGEST ===\n"))
            self.assertTrue(rendered.endswith("=== END CI FAILURE DIGEST ===\n"))
            self.assertIn("Failed step: test server (exit 1)\n", rendered)
            self.assertIn("Failed test files (2):\n", rendered)
            self.assertIn(
                "  - server/src/__tests__/issues.test.ts :: issues creates issue — AssertionError: expected 500 to be 201\n",
                rendered,
            )
            self.assertIn(
                "Reproduce locally:\n"
                "  .xlab/dev.sh test server/src/__tests__/issues.test.ts packages/db/src/schema.test.ts\n",
                rendered,
            )

    def test_parses_vitest_terminal_logs_including_project_prefix_and_progress_tree(self):
        with tempfile.TemporaryDirectory() as tmp:
            log_path = pathlib.Path(tmp) / "shard.log"
            log_path.write_text(
                "\x1b[31m ❯\x1b[39m server/src/__tests__/early-crash.test.ts (2 tests | 1 failed) 85ms\n"
                "   × handles teardown cleanly 40ms\n"
                "     → spawn /bin/ps ENOENT\n"
                "\n"
                "⎯⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯\n"
                "\n"
                " FAIL  packages/db/src/broken.test.ts [ packages/db/src/broken.test.ts ]\n"
                "SyntaxError: Unexpected end of input\n"
                " ❯ packages/db/src/broken.test.ts:1:1\n"
                "\n"
                "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯\n"
                "\n"
                " FAIL  [server] server/src/__tests__/issues.test.ts > issues > creates issue\n"
                "AssertionError: expected 500 to be 201\n"
                " ❯ server/src/__tests__/issues.test.ts:42:17\n",
                encoding="utf-8",
            )

            failures = digest.parse_vitest_log(log_path)
            self.assertEqual(len(failures), 3)
            self.assertEqual(failures[0].file_path, "packages/db/src/broken.test.ts")
            self.assertEqual(failures[0].test_name, "<suite error>")
            self.assertIn("SyntaxError: Unexpected end of input", failures[0].error)
            self.assertEqual(failures[1].file_path, "server/src/__tests__/issues.test.ts")
            self.assertEqual(failures[1].test_name, "issues > creates issue")
            self.assertEqual(failures[1].error, "AssertionError: expected 500 to be 201")
            self.assertEqual(failures[2].file_path, "server/src/__tests__/early-crash.test.ts")
            self.assertEqual(failures[2].test_name, "handles teardown cleanly")
            self.assertEqual(failures[2].error, "spawn /bin/ps ENOENT")

    def test_deduplicates_failures_across_multiple_reports_and_logs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp) / "repo"
            ddir = pathlib.Path(tmp) / "digest"
            root.mkdir()
            ddir.mkdir()

            suite = {
                "name": str(root / "server/src/__tests__/dup.test.ts"),
                "status": "failed",
                "assertionResults": [
                    {
                        "fullName": "dup fails once",
                        "status": "failed",
                        "failureMessages": ["Error: boom"],
                    },
                    {
                        "fullName": "dup fails once",
                        "status": "failed",
                        "failureMessages": ["Error: boom again"],
                    },
                ],
            }
            (ddir / "vitest-a.json").write_text(
                json.dumps({"testResults": [suite]}), encoding="utf-8"
            )
            (ddir / "vitest-b.json").write_text(
                json.dumps({"testResults": [suite]}), encoding="utf-8"
            )
            log_path = ddir / "changed-server.log"
            log_path.write_text(
                " FAIL  server/src/__tests__/dup.test.ts > dup fails once\n"
                "Error: boom from log\n",
                encoding="utf-8",
            )

            failures = digest.collect_vitest_failures(
                ddir, repo_root=root, log_files=[log_path]
            )
            self.assertEqual(len(failures), 1)
            self.assertEqual(failures[0].error, "Error: boom")

            rendered = digest.format_digest(step="test server", exit_code=1, failures=failures)
            self.assertEqual(rendered.count("dup fails once"), 1)
            self.assertIn(
                "  .xlab/dev.sh test server/src/__tests__/dup.test.ts\n",
                rendered,
            )

    def test_truncates_strictly_within_4096_bytes_keeping_footer_and_repro(self):
        failures = [
            digest.FailedTest(
                file_path=f"server/src/__tests__/suite-{i:03d}.test.ts",
                test_name=f"suite {i:03d} handles concurrent worker shutdown gracefully",
                error=f"AssertionError: expected status 200 but received 500 with detail payload #{i:03d} — extra context",
            )
            for i in range(80)
        ]

        rendered = digest.format_digest(
            step="test server",
            exit_code=1,
            failures=failures,
            max_bytes=4096,
        )
        encoded = rendered.encode("utf-8")
        self.assertLessEqual(len(encoded), 4096)
        self.assertTrue(rendered.startswith("=== CI FAILURE DIGEST ===\n"))
        self.assertTrue(rendered.endswith("=== END CI FAILURE DIGEST ===\n"))
        self.assertIn("Failed test files (80):\n", rendered)
        self.assertIn("more failures truncated)", rendered)
        self.assertIn("Reproduce locally:\n  .xlab/dev.sh test ", rendered)
        self.assertIn("more failed files)", rendered)

    def test_small_max_bytes_budget_still_bounded(self):
        failures = [
            digest.FailedTest("a.test.ts", "test a", "Error: failed a"),
            digest.FailedTest("b.test.ts", "test b", "Error: failed b"),
        ]
        for limit in (512, 256, 128):
            rendered = digest.format_digest(
                step="test server",
                exit_code=1,
                failures=failures,
                max_bytes=limit,
            )
            self.assertLessEqual(len(rendered.encode("utf-8")), limit)
            self.assertTrue(rendered.startswith("=== CI FAILURE DIGEST ===\n"))
            self.assertTrue(rendered.endswith("=== END CI FAILURE DIGEST ===\n"))

    def test_non_vitest_typecheck_install_lane_and_full_repro_defaults(self):
        with tempfile.TemporaryDirectory() as tmp:
            log_path = pathlib.Path(tmp) / "typecheck.log"
            log_path.write_text(
                "info checking layer below\n"
                "server/src/routes/issues.ts(102,15): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.\n"
                "server/src/routes/issues.ts(115,3): error TS2322: Type 'null' is not assignable to type 'string'.\n"
                "noise line after\n",
                encoding="utf-8",
            )

            excerpt = digest.extract_log_excerpt([log_path])
            self.assertEqual(len(excerpt), 2)
            self.assertIn("error TS2345", excerpt[0])

            rendered = digest.format_digest(
                step="typecheck",
                exit_code=2,
                log_excerpt=excerpt,
            )
            self.assertLessEqual(len(rendered.encode("utf-8")), 4096)
            self.assertIn("Failed step: typecheck (exit 2)\n", rendered)
            self.assertIn("Failure excerpt:\n", rendered)
            self.assertIn("error TS2345", rendered)
            self.assertIn("Reproduce locally:\n  .xlab/dev.sh typecheck\n", rendered)
            self.assertNotIn("Failed test files", rendered)

            install_rendered = digest.format_digest(step="install", exit_code=1)
            self.assertIn("Failed step: install (exit 1)\n", install_rendered)
            self.assertIn("Reproduce locally:\n  .xlab/dev.sh install\n", install_rendered)

            xlab_rendered = digest.format_digest(step="xlab-scripts", exit_code=1)
            self.assertIn(
                "Reproduce locally:\n  python3 -m unittest discover -s .xlab -p 'test_*.py'\n",
                xlab_rendered,
            )

            lane_rendered = digest.format_digest(
                step="lane 3",
                exit_code=1,
                failed_shards=["serialized 2/9"],
            )
            self.assertIn(
                "Reproduce locally:\n"
                "  CI_TEST_SCOPE=lane CI_TEST_LANE=3 nix develop path:./.xlab --command .xlab/ci.sh\n",
                lane_rendered,
            )

            full_rendered = digest.format_digest(step="test", exit_code=1)
            self.assertIn(
                "Reproduce locally:\n  .xlab/dev.sh run pnpm test:run\n",
                full_rendered,
            )

    def test_failed_shards_and_malformed_json_tolerance(self):
        with tempfile.TemporaryDirectory() as tmp:
            ddir = pathlib.Path(tmp)
            (ddir / "vitest-broken.json").write_text("{truncated", encoding="utf-8")
            (ddir / "vitest-empty.json").write_text("", encoding="utf-8")

            failures = digest.collect_vitest_failures(ddir)
            self.assertEqual(failures, [])

            rendered = digest.format_digest(
                step="lane 3",
                exit_code=1,
                failed_shards=["general-server-without-chat 7/12", "serialized 4/9"],
                repro_cmds=[".xlab/dev.sh run pnpm test:run:serialized -- --shard-index 3 --shard-count 9"],
            )
            self.assertIn("Failed shards (2):\n", rendered)
            self.assertIn("  - general-server-without-chat 7/12\n", rendered)
            self.assertIn("  - serialized 4/9\n", rendered)
            self.assertIn(
                "Reproduce locally:\n"
                "  .xlab/dev.sh run pnpm test:run:serialized -- --shard-index 3 --shard-count 9\n",
                rendered,
            )

    def test_cli_entrypoint_isolated_python(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp) / "repo"
            ddir = pathlib.Path(tmp) / "digest"
            root.mkdir()
            ddir.mkdir()
            (ddir / "vitest-workspaces.json").write_text(
                json.dumps(
                    {
                        "testResults": [
                            {
                                "name": str(root / "cli/src/index.test.ts"),
                                "status": "failed",
                                "assertionResults": [
                                    {
                                        "fullName": "cli prints help",
                                        "status": "failed",
                                        "failureMessages": ["AssertionError: expected help text"],
                                    }
                                ],
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )

            proc = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    str(HERE / "ci_failure_digest.py"),
                    "--step",
                    "test workspaces",
                    "--exit-code",
                    "1",
                    "--digest-dir",
                    str(ddir),
                    "--repo-root",
                    str(root),
                ],
                check=True,
                capture_output=True,
                text=True,
            )
            self.assertLessEqual(len(proc.stdout.encode("utf-8")), 4096)
            self.assertIn("Failed step: test workspaces (exit 1)\n", proc.stdout)
            self.assertIn("cli/src/index.test.ts :: cli prints help", proc.stdout)
            self.assertIn("  .xlab/dev.sh test cli/src/index.test.ts\n", proc.stdout)

            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = digest.main(
                    [
                        "--step",
                        "test workspaces",
                        "--exit-code",
                        "1",
                        "--digest-dir",
                        str(ddir),
                        "--repo-root",
                        str(root),
                    ]
                )
            self.assertEqual(rc, 0)
            self.assertEqual(buf.getvalue(), proc.stdout)


class CiShellToDigestBehavioralTest(unittest.TestCase):
    """End-to-end behavioral tests running the real .xlab/ci.sh into ci_failure_digest.py."""

    def _make_stub_repo(self, *, lanes_text: str, pnpm_script: str, include_dummy_test: bool = False):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = pathlib.Path(tmp.name)
        repo = base / "repo"
        xlab = repo / ".xlab"
        stub_bin = base / "bin"
        xlab.mkdir(parents=True)
        stub_bin.mkdir()

        subprocess.run(["git", "init", "--quiet", str(repo)], check=True)
        for name in ("ci.sh", "ci_failure_digest.py", "full_test_lanes.py", "pnpm_install.sh"):
            shutil.copy2(HERE / name, xlab / name)
        (xlab / "full-test-lanes.txt").write_text(lanes_text, encoding="utf-8")
        if include_dummy_test:
            (xlab / "test_ok.py").write_text(
                "import unittest\nclass Ok(unittest.TestCase):\n    def test_ok(self): pass\n",
                encoding="utf-8",
            )

        pnpm_path = stub_bin / "pnpm"
        pnpm_path.write_text("#!/usr/bin/env bash\nset -euo pipefail\n" + pnpm_script, encoding="utf-8")
        pnpm_path.chmod(pnpm_path.stat().st_mode | stat.S_IEXEC)

        env = {
            **os.environ,
            "PATH": f"{stub_bin}:{os.environ.get('PATH', '')}",
            "CI_SHM_TMPDIR": "0",
        }
        env.pop("XLAB_GLIBC", None)
        return repo, env

    def _extract_digest(self, stdout: str) -> str:
        start = stdout.index("=== CI FAILURE DIGEST ===")
        end = stdout.index("=== END CI FAILURE DIGEST ===") + len("=== END CI FAILURE DIGEST ===")
        block = stdout[start:end] + "\n"
        self.assertLessEqual(len(block.encode("utf-8")), 4096)
        return block

    def test_lane_failure_with_vitest_output_and_early_crash(self):
        lanes_text = (
            "2 general-server-without-chat 4/12\n"
            "2 serialized 1/9\n"
        )
        pnpm_script = r"""
case "$*" in
  *"test:run:general"*)
    echo " FAIL  [server] server/src/__tests__/issues.test.ts > issues > creates issue"
    echo "AssertionError: expected 500 to be 201"
    echo " ❯ server/src/__tests__/issues.test.ts:42:17"
    exit 1
    ;;
  *"test:run:serialized"*)
    echo "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory" >&2
    exit 134
    ;;
  *)
    exit 0
    ;;
esac
"""
        repo, env = self._make_stub_repo(lanes_text=lanes_text, pnpm_script=pnpm_script)
        env.update({"CI_TEST_SCOPE": "lane", "CI_TEST_LANE": "2"})

        proc = subprocess.run(
            ["bash", str(repo / ".xlab/ci.sh")],
            cwd=repo,
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc.returncode, 0)
        block = self._extract_digest(proc.stdout)
        self.assertIn("Failed step: lane 2 (exit 1)\n", block)
        self.assertIn("Failed test files (1):\n", block)
        self.assertIn(
            "  - server/src/__tests__/issues.test.ts :: issues > creates issue — AssertionError: expected 500 to be 201\n",
            block,
        )
        self.assertIn("Failed shards (2):\n", block)
        self.assertIn("  - general-server-without-chat 4/12\n", block)
        self.assertIn("  - serialized 1/9\n", block)
        self.assertIn("FATAL ERROR: Reached heap limit", block)
        self.assertIn(
            "Reproduce locally:\n"
            "  .xlab/dev.sh test server/src/__tests__/issues.test.ts\n",
            block,
        )

    def test_lane_early_crash_before_vitest_output_emits_shard_repro(self):
        lanes_text = "2 serialized 1/9\n"
        pnpm_script = r"""
case "$*" in
  *"test:run:serialized"*)
    echo "Error: preflight workspace links missing before vitest start" >&2
    exit 1
    ;;
  *)
    exit 0
    ;;
esac
"""
        repo, env = self._make_stub_repo(lanes_text=lanes_text, pnpm_script=pnpm_script)
        env.update({"CI_TEST_SCOPE": "lane", "CI_TEST_LANE": "2"})

        proc = subprocess.run(
            ["bash", str(repo / ".xlab/ci.sh")],
            cwd=repo,
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc.returncode, 0)
        block = self._extract_digest(proc.stdout)
        self.assertIn("Failed step: lane 2 (exit 1)\n", block)
        self.assertIn("Failed shards (1):\n", block)
        self.assertIn("  - serialized 1/9\n", block)
        self.assertIn("Failure excerpt:\n", block)
        self.assertIn("Error: preflight workspace links missing before vitest start", block)
        self.assertIn(
            "Reproduce locally:\n"
            "  .xlab/dev.sh run pnpm test:run:serialized -- --shard-index 0 --shard-count 9\n",
            block,
        )

    def test_full_scope_failure_captures_log_for_vitest_and_early_crash(self):
        vitest_script = r"""
case "$*" in
  "test:run")
    echo " FAIL  cli/src/index.test.ts > cli > parses flags"
    echo "AssertionError: expected true to be false"
    exit 1
    ;;
  *)
    exit 0
    ;;
esac
"""
        repo, env = self._make_stub_repo(
            lanes_text="1 static\n",
            pnpm_script=vitest_script,
            include_dummy_test=True,
        )
        env["CI_TEST_SCOPE"] = "full"

        proc = subprocess.run(
            ["bash", str(repo / ".xlab/ci.sh")],
            cwd=repo,
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc.returncode, 0)
        block = self._extract_digest(proc.stdout)
        self.assertIn("Failed step: test (exit 1)\n", block)
        self.assertIn("cli/src/index.test.ts :: cli > parses flags — AssertionError: expected true to be false", block)
        self.assertIn(
            "Reproduce locally:\n"
            "  .xlab/dev.sh test cli/src/index.test.ts\n",
            block,
        )

        crash_script = r"""
case "$*" in
  "test:run")
    echo "Error: runner crashed before collecting tests" >&2
    exit 2
    ;;
  *)
    exit 0
    ;;
esac
"""
        repo2, env2 = self._make_stub_repo(
            lanes_text="1 static\n",
            pnpm_script=crash_script,
            include_dummy_test=True,
        )
        env2["CI_TEST_SCOPE"] = "full"

        proc2 = subprocess.run(
            ["bash", str(repo2 / ".xlab/ci.sh")],
            cwd=repo2,
            env=env2,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc2.returncode, 2)
        block2 = self._extract_digest(proc2.stdout)
        self.assertIn("Failed step: test (exit 2)\n", block2)
        self.assertIn("Failure excerpt:\n", block2)
        self.assertIn("Error: runner crashed before collecting tests", block2)
        self.assertIn(
            "Reproduce locally:\n"
            "  .xlab/dev.sh run pnpm test:run\n",
            block2,
        )

    def test_changed_scope_preserves_test_failure_exit_code_in_parallel_and_sequential_modes(self):
        real_git = real_git_binary()
        self.assertIsNotNone(real_git)

        for parallel_flag in ("1", "0"):
            with self.subTest(parallel=parallel_flag):
                tmp = tempfile.TemporaryDirectory()
                self.addCleanup(tmp.cleanup)
                base = pathlib.Path(tmp.name)
                repo = base / "repo"
                xlab = repo / ".xlab"
                stub_bin = base / "bin"
                xlab.mkdir(parents=True)
                stub_bin.mkdir()

                git_env = {
                    **os.environ,
                    "GIT_AUTHOR_NAME": "t",
                    "GIT_AUTHOR_EMAIL": "t@t",
                    "GIT_COMMITTER_NAME": "t",
                    "GIT_COMMITTER_EMAIL": "t@t",
                    "GIT_CONFIG_NOSYSTEM": "1",
                    "GIT_CONFIG_GLOBAL": os.devnull,
                }
                subprocess.run([real_git, "init", "--quiet", "-b", "xlab", str(repo)], env=git_env, check=True)

                for name in (
                    "ci.sh",
                    "ci_failure_digest.py",
                    "ci_scope.py",
                    "ci_test_map.py",
                    "full_test_lanes.py",
                    "pnpm_install.sh",
                ):
                    shutil.copy2(HERE / name, xlab / name)
                (xlab / "ci-test-map.txt").write_text("", encoding="utf-8")
                (xlab / "test_ok.py").write_text(
                    "import unittest\nclass Ok(unittest.TestCase):\n    def test_ok(self): pass\n",
                    encoding="utf-8",
                )
                (repo / "pnpm-workspace.yaml").write_text(
                    "packages:\n"
                    "  - 'server'\n"
                    "  - 'packages/plugins/sdk'\n"
                    "  - 'packages/paperclip-runner'\n",
                    encoding="utf-8",
                )
                (repo / "packages/plugins/sdk").mkdir(parents=True)
                (repo / "packages/plugins/sdk/package.json").write_text(
                    json.dumps({"name": "@paperclipai/plugin-sdk", "scripts": {"ensure-build-deps": "true"}}),
                    encoding="utf-8",
                )
                (repo / "packages/paperclip-runner").mkdir(parents=True)
                (repo / "packages/paperclip-runner/package.json").write_text(
                    json.dumps({"name": "@paperclipai/paperclip-runner", "scripts": {"build:typescript": "true"}}),
                    encoding="utf-8",
                )
                (repo / "server/src/__tests__").mkdir(parents=True)
                (repo / "server/package.json").write_text(
                    json.dumps(
                        {
                            "name": "@paperclipai/server",
                            "dependencies": {
                                "@paperclipai/plugin-sdk": "workspace:*",
                                "@paperclipai/paperclip-runner": "workspace:*",
                            },
                            "scripts": {
                                "typecheck": (
                                    "pnpm --filter @paperclipai/paperclip-runner run build:typescript && "
                                    "pnpm --filter @paperclipai/plugin-sdk ensure-build-deps && true"
                                ),
                                "build": "pnpm run prepare:runner-vendor && true",
                            },
                        }
                    ),
                    encoding="utf-8",
                )
                subprocess.run([real_git, "-C", str(repo), "add", "."], env=git_env, check=True)
                subprocess.run([real_git, "-C", str(repo), "commit", "--quiet", "-m", "base"], env=git_env, check=True)
                subprocess.run([real_git, "-C", str(repo), "branch", "ci-base"], env=git_env, check=True)

                # Add a changed server test file on HEAD.
                (repo / "server/src/__tests__/issues.test.ts").write_text(
                    "test('creates issue', () => {});\n", encoding="utf-8"
                )
                subprocess.run(
                    [real_git, "-C", str(repo), "add", "server/src/__tests__/issues.test.ts"],
                    env=git_env,
                    check=True,
                )
                subprocess.run(
                    [real_git, "-C", str(repo), "commit", "--quiet", "-m", "add failing server test"],
                    env=git_env,
                    check=True,
                )

                # Offline git wrapper: skip external upstream tag fetch while delegating all other git commands.
                git_stub = stub_bin / "git"
                git_stub.write_text(
                    f"#!/usr/bin/env bash\n"
                    f"if [ \"${{1:-}}\" = fetch ]; then exit 0; fi\n"
                    f"exec {real_git!r} \"$@\"\n",
                    encoding="utf-8",
                )
                git_stub.chmod(git_stub.stat().st_mode | stat.S_IEXEC)

                # Standalone pnpm stub: install/preflight/typecheck/build succeed, vitest writes JSON and fails with exit 2.
                pnpm_stub = stub_bin / "pnpm"
                pnpm_stub.write_text(
                    f"""#!/usr/bin/env bash
set -euo pipefail
if [ "${{1:-}}" = "m" ] && [ "${{2:-}}" = "ls" ]; then
  printf '[{{"path":"{repo}/server"}},{{"path":"{repo}/packages/plugins/sdk"}},{{"path":"{repo}/packages/paperclip-runner"}}]\\n'
  exit 0
fi
if [ "${{1:-}}" = "exec" ] && [ "${{2:-}}" = "vitest" ]; then
  out_json=""
  for arg in "$@"; do
    case "$arg" in
      --outputFile.json=*) out_json="${{arg#--outputFile.json=}}" ;;
    esac
  done
  if [ -n "$out_json" ]; then
    cat >"$out_json" <<'JSON'
{{"testResults":[{{"name":"{repo}/server/src/__tests__/issues.test.ts","status":"failed","assertionResults":[{{"fullName":"issues creates issue","status":"failed","failureMessages":["AssertionError: expected 500 to be 201"]}}]}}]}}
JSON
  fi
  echo " FAIL  server/src/__tests__/issues.test.ts > issues creates issue"
  echo "AssertionError: expected 500 to be 201"
  exit 2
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
                    "CI_PARALLEL_TYPECHECK_AND_TEST": parallel_flag,
                    "CI_SHM_TMPDIR": "0",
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
                    2,
                    f"parallel={parallel_flag} stdout={proc.stdout}\nstderr={proc.stderr}",
                )
                if parallel_flag == "1":
                    self.assertIn("::: overlapping typecheck+build", proc.stdout)
                else:
                    self.assertNotIn("::: overlapping typecheck+build", proc.stdout)

                block = self._extract_digest(proc.stdout)
                self.assertIn("Failed step: test server (exit 2)\n", block)
                self.assertIn("Failed test files (1):\n", block)
                self.assertIn(
                    "  - server/src/__tests__/issues.test.ts :: issues creates issue — AssertionError: expected 500 to be 201\n",
                    block,
                )
                self.assertIn(
                    "Reproduce locally:\n"
                    "  .xlab/dev.sh test server/src/__tests__/issues.test.ts\n",
                    block,
                )


if __name__ == "__main__":
    unittest.main()

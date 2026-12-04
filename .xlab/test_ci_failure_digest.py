"""Unit tests for .xlab/ci_failure_digest.py."""

from __future__ import annotations

import io
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout

HERE = pathlib.Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import ci_failure_digest as digest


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

    def test_deduplicates_failures_across_multiple_reports(self):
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

            failures = digest.collect_vitest_failures(ddir, repo_root=root)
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

    def test_non_vitest_typecheck_and_install_failures(self):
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
            )
            self.assertIn("Failed shards (2):\n", rendered)
            self.assertIn("  - general-server-without-chat 7/12\n", rendered)
            self.assertIn("  - serialized 4/9\n", rendered)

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


if __name__ == "__main__":
    unittest.main()

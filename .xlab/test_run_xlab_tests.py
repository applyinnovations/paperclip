"""Tests for .xlab/run_xlab_tests.py, the parallel .xlab test runner (APP-8312)."""

import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = pathlib.Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import run_xlab_tests  # noqa: E402

PASS = "import unittest\nclass T(unittest.TestCase):\n    def test_a(self): pass\n    def test_b(self): pass\n"
FAIL = "import unittest\nclass T(unittest.TestCase):\n    def test_a(self): self.fail('boom from fixture')\n"
SIBLING = (
    "import unittest\nimport helper_mod\n"
    "class T(unittest.TestCase):\n    def test_a(self): self.assertEqual(helper_mod.VALUE, 7)\n"
)
SLEEP = "import time, unittest\nclass T(unittest.TestCase):\n    def test_a(self): time.sleep(1.5)\n"


class RunXlabTestsTests(unittest.TestCase):
    def _run(self, modules, *args, workers=None):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        xlab = pathlib.Path(tmp.name) / ".xlab"
        xlab.mkdir()
        shutil.copy2(HERE / "run_xlab_tests.py", xlab / "run_xlab_tests.py")
        for name, text in modules.items():
            (xlab / name).write_text(text, encoding="utf-8")
        env = {k: v for k, v in os.environ.items() if k != "XLAB_TESTS_WORKERS"}
        if workers is not None:
            env["XLAB_TESTS_WORKERS"] = workers
        start = time.monotonic()
        proc = subprocess.run(
            [sys.executable, str(xlab / "run_xlab_tests.py"), *args],
            capture_output=True, text=True, env=env,
        )
        return proc, time.monotonic() - start

    def test_all_passing_modules_exit_zero(self):
        proc, _ = self._run({"test_one.py": PASS, "test_two.py": PASS, "helper_mod.py": "VALUE = 7\n",
                             "test_sibling.py": SIBLING})
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("ok   test_one.py (2 tests", proc.stdout)
        self.assertIn("ok   test_sibling.py (1 tests", proc.stdout)
        self.assertIn("5 tests in 3 modules passed", proc.stdout)
        self.assertNotIn("helper_mod.py (", proc.stdout)

    def test_any_failing_module_exits_non_zero_with_its_output(self):
        proc, _ = self._run({"test_one.py": PASS, "test_bad.py": FAIL})
        self.assertEqual(proc.returncode, 1, proc.stdout)
        self.assertIn("FAIL test_bad.py", proc.stdout)
        self.assertIn("boom from fixture", proc.stdout)
        self.assertIn("ok   test_one.py", proc.stdout)
        self.assertIn("1 of 2 modules failed", proc.stdout)

    def test_import_error_counts_as_failure(self):
        proc, _ = self._run({"test_broken.py": "import does_not_exist_anywhere\n"})
        self.assertEqual(proc.returncode, 1, proc.stdout)
        self.assertIn("FAIL test_broken.py", proc.stdout)

    def test_modules_run_side_by_side(self):
        modules = {f"test_sleep{i}.py": SLEEP for i in range(4)}
        proc, elapsed = self._run(modules, workers="4")
        self.assertEqual(proc.returncode, 0, proc.stdout)
        self.assertIn("4 modules, 4 at a time", proc.stdout)
        self.assertLess(elapsed, 4 * 1.5)

    def test_named_modules_only(self):
        proc, _ = self._run({"test_one.py": PASS, "test_bad.py": FAIL}, "test_one.py")
        self.assertEqual(proc.returncode, 0, proc.stdout)
        self.assertNotIn("test_bad.py", proc.stdout)

    def test_nothing_to_run_or_bad_worker_count_exits_two(self):
        proc, _ = self._run({})
        self.assertEqual(proc.returncode, 2)
        proc, _ = self._run({"test_one.py": PASS}, "test_missing.py")
        self.assertEqual(proc.returncode, 2)
        for bad in ("0", "-1", "two"):
            with self.subTest(workers=bad):
                proc, _ = self._run({"test_one.py": PASS}, workers=bad)
                self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
                self.assertIn("XLAB_TESTS_WORKERS", proc.stderr)

    def test_worker_count(self):
        self.assertEqual(run_xlab_tests.worker_count({}, cpus=32), 4)
        self.assertEqual(run_xlab_tests.worker_count({}, cpus=2), 2)
        self.assertEqual(run_xlab_tests.worker_count({}, cpus=0), 1)
        self.assertEqual(run_xlab_tests.worker_count({"XLAB_TESTS_WORKERS": "8"}, cpus=2), 8)
        self.assertEqual(run_xlab_tests.worker_count({"XLAB_TESTS_WORKERS": " "}, cpus=3), 3)

    def test_discovers_every_real_module_largest_first(self):
        modules = run_xlab_tests.discover_modules()
        names = [m.name for m in modules]
        self.assertEqual(sorted(names), sorted(p.name for p in HERE.glob("test_*.py")))
        sizes = [m.stat().st_size for m in modules]
        self.assertEqual(sizes, sorted(sizes, reverse=True))

    def test_ci_and_pr_check_use_the_runner(self):
        self.assertIn("python3 .xlab/run_xlab_tests.py", (HERE / "ci.sh").read_text(encoding="utf-8"))
        self.assertIn('python3 "$root/.xlab/run_xlab_tests.py"', (HERE / "dev.sh").read_text(encoding="utf-8"))
        for script in ("ci.sh", "dev.sh"):
            self.assertNotIn("unittest discover -s .xlab", (HERE / script).read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()

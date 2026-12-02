"""Tests for superseded.sh and ci.sh's use of it, against a local "remote".

python3 -m unittest discover -s .xlab -p 'test_*.py'
"""

import os
import pathlib
import shutil
import subprocess
import tempfile
import time
import unittest

HERE = pathlib.Path(__file__).resolve().parent
SCRIPT = HERE / "superseded.sh"

ENV = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
       "GIT_COMMITTER_EMAIL": "t@t", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull}
# The tests run inside ci.sh in CI; a nested ci.sh must not inherit its PR.
# BASH_ENV could reset PATH, and with it the stub, in ci.sh.
for name in ("CI_PR_NUMBER", "CI_REPO_URL", "CI_REVISION", "CI_SUPERSEDED_INTERVAL", "CI_TEST_SCOPE", "BASH_ENV"):
    ENV.pop(name, None)


def git(cwd, *args):
    return subprocess.run(["git", "-C", str(cwd), *args], env=ENV, check=True,
                          capture_output=True, text=True).stdout.strip()


class RemoteTestCase(unittest.TestCase):
    """A bare "remote" whose refs/pull/7/head points at one of two commits."""

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.work = self.tmp / "work"
        self.work.mkdir()
        git(self.work, "init", "-q")
        (self.work / "a").write_text("1\n")
        git(self.work, "add", "a")
        git(self.work, "commit", "-qm", "first")
        self.old = git(self.work, "rev-parse", "HEAD")
        (self.work / "a").write_text("2\n")
        git(self.work, "commit", "-qam", "second")
        self.new = git(self.work, "rev-parse", "HEAD")
        self.remote = self.tmp / "remote.git"
        git(self.tmp, "init", "-q", "--bare", str(self.remote))
        git(self.work, "push", "-q", str(self.remote), "HEAD:refs/heads/xlab")
        self.set_head(self.old)

    def set_head(self, sha):
        git(self.remote, "update-ref", "refs/pull/7/head", sha)

    def check(self, revision, url=None, pr="7"):
        return subprocess.run([str(SCRIPT), "check", str(url or self.remote), pr, revision],
                              env=ENV, capture_output=True, text=True)


class CheckTest(RemoteTestCase):
    def test_head_runs(self):
        result = self.check(self.old)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")

    def test_older_commit_is_superseded(self):
        self.set_head(self.new)
        result = self.check(self.old)
        self.assertEqual(result.returncode, 0)
        self.assertIn(f"head is now {self.new}", result.stdout)

    def test_unreadable_head_runs(self):
        # When in doubt, run: no such PR, or no reachable remote.
        self.assertEqual(self.check(self.old, pr="8").returncode, 1)
        self.assertEqual(self.check(self.old, url=self.tmp / "missing.git").returncode, 1)

    def test_bad_usage(self):
        result = subprocess.run([str(SCRIPT), "check", "x"], env=ENV, capture_output=True, text=True)
        self.assertEqual(result.returncode, 2)


class CiScriptTest(RemoteTestCase):
    """ci.sh in a copy of the repository whose first step hangs."""

    def start_ci(self):
        repo = self.tmp / "repo"
        (repo / ".xlab").mkdir(parents=True)
        for name in ("ci.sh", "superseded.sh"):
            shutil.copy2(HERE / name, repo / ".xlab" / name)
        git(repo, "init", "-q")
        stubs = self.tmp / "stubs"
        stubs.mkdir()
        # ci.sh's first step is `python3 -m unittest ...`.
        (stubs / "python3").write_text("#!/usr/bin/env bash\nexec sleep 300\n")
        (stubs / "python3").chmod(0o755)
        env = {**ENV, "PATH": f"{stubs}:{ENV['PATH']}", "CI_PR_NUMBER": "7",
               "CI_REPO_URL": str(self.remote), "CI_REVISION": self.old,
               "CI_SUPERSEDED_INTERVAL": "0.2"}
        env.pop("XLAB_GLIBC", None)
        process = subprocess.Popen([str(repo / ".xlab" / "ci.sh")], cwd=repo, env=env,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                   start_new_session=True)
        self.addCleanup(self.kill_group, process)
        return process

    @staticmethod
    def kill_group(process):
        try:
            os.killpg(process.pid, 9)
        except ProcessLookupError:
            pass
        process.communicate()

    def group_alive(self, process):
        try:
            os.killpg(process.pid, 0)
            return True
        except ProcessLookupError:
            return False

    def test_push_stops_the_running_step(self):
        process = self.start_ci()
        time.sleep(1)
        self.assertIsNone(process.poll(), "ci.sh ended before the PR moved")
        self.set_head(self.new)
        output, _ = process.communicate(timeout=20)
        self.assertEqual(process.returncode, 0, output)
        self.assertIn("::: superseded:", output)
        self.assertIn("::: stopped:", output)
        # The hung step and the watcher are gone too.
        deadline = time.monotonic() + 10
        while self.group_alive(process) and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertFalse(self.group_alive(process))

    def test_head_keeps_running(self):
        process = self.start_ci()
        time.sleep(1.5)
        self.assertIsNone(process.poll())


if __name__ == "__main__":
    unittest.main()

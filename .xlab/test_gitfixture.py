"""Tests for gitfixture.py, the shared git test setup.

python3 -m unittest discover -s .xlab -p 'test_*.py'
"""

import os
import pathlib
import subprocess
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from gitfixture import NO_BACKGROUND, fixture_dir, git_env  # noqa: E402


class GitEnvTest(unittest.TestCase):
    def test_keeps_config_the_caller_already_passes(self):
        env = git_env({**os.environ, "GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "core.x",
                       "GIT_CONFIG_VALUE_0": "y"})
        self.assertEqual(env["GIT_CONFIG_COUNT"], str(1 + len(NO_BACKGROUND)))
        self.assertEqual((env["GIT_CONFIG_KEY_0"], env["GIT_CONFIG_VALUE_0"]), ("core.x", "y"))
        config = subprocess.run(["git", "config", "--list"], env=env, capture_output=True, text=True,
                                check=True, cwd=fixture_dir(self)).stdout.splitlines()
        expected = ["core.x=y", *(f"{k.lower()}={v}" for k, v in NO_BACKGROUND.items())]
        self.assertLessEqual(set(expected), set(config))


if __name__ == "__main__":
    unittest.main()

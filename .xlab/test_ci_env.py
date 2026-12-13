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

            git_env = {
                **os.environ,
                "GIT_AUTHOR_NAME": "Test",
                "GIT_AUTHOR_EMAIL": "test@example.com",
                "GIT_COMMITTER_NAME": "Test",
                "GIT_COMMITTER_EMAIL": "test@example.com",
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_CONFIG_GLOBAL": os.devnull,
            }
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


if __name__ == "__main__":
    unittest.main()

"""Regression tests for test-affected stale-branch, WIP-autosave, and hookTimeout guards (APP-5496).

Verifies:
  1. The `SCRIPT` extracted from `.tekton/pull-request.yaml` fails fast before
     `nix develop` (both under POSIX `sh -eu` and `bash -euo pipefail`) on:
       - Stale PR checkouts missing `.xlab/ci_scope.py` or missing
         `git merge-base "$CI_BASE_REF" HEAD` scoping in `.xlab/ci.sh`
       - Automated Paperclip WIP autosave commits (subject regex and/or body
         marker from `server/src/services/workspace-wip-persistence.ts`),
         always exiting non-zero so WIP never passes the required merge gate
       - Automated WIP autosave commits on stale branches
     and passes through to `nix develop path:./.xlab --command .xlab/ci.sh` on
     modern non-WIP commits (including the repository's real `.xlab/ci.sh` and
     `.xlab/ci_scope.py`).
  2. `.xlab/ci.sh` (`CI_TEST_SCOPE=changed`) exports
     `PAPERCLIP_VITEST_HOOK_TIMEOUT_MS` (default `120000`, caller-overridable)
     and propagates it to vitest in both overlapped parallel and sequential
     paths, while `as_test_user` preserves it in both FHS CI and non-FHS modes.

python3 -m unittest discover -s .xlab -p 'test_*.py'
"""

import json
import os
import pathlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parent
PR_MANIFEST = REPO / ".tekton" / "pull-request.yaml"
CI_SH = HERE / "ci.sh"
CI_SCOPE_PY = HERE / "ci_scope.py"

if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import gitfixture  # noqa: E402
import xlab_test_git  # noqa: E402

REAL_GIT = xlab_test_git.real_git()
WIP_BODY_MARKER = (
    "Paperclip committed this automatically so the worktree can be evicted "
    "from local disk and restored from GitHub."
)
SERVER_TYPECHECK_PREFIX = (
    "pnpm --filter @paperclipai/paperclip-runner run build:typescript && "
    "pnpm --filter @paperclipai/plugin-sdk ensure-build-deps && "
)


def extract_pull_request_script(manifest_path=PR_MANIFEST):
    """Extract the `SCRIPT` param block scalar from `.tekton/pull-request.yaml`."""
    lines = manifest_path.read_text(encoding="utf-8").splitlines()
    for idx, line in enumerate(lines):
        if re.match(r"^\s*-\s*name:\s*SCRIPT\s*$", line):
            value_idx = idx + 1
            if value_idx >= len(lines) or not re.match(r"^\s*value:\s*\|[-+]?\s*$", lines[value_idx]):
                raise AssertionError(f"Expected YAML block scalar after `- name: SCRIPT` at line {idx + 1}")
            body = []
            block_indent = None
            for body_line in lines[value_idx + 1 :]:
                if not body_line.strip():
                    body.append("")
                    continue
                indent = len(body_line) - len(body_line.lstrip(" "))
                if block_indent is None:
                    block_indent = indent
                if indent < block_indent:
                    break
                body.append(body_line[block_indent:])
            while body and body[-1] == "":
                body.pop()
            return "\n".join(body) + "\n"
    raise AssertionError(f"Could not find `- name: SCRIPT` in {manifest_path}")


class PullRequestGuardScriptTests(unittest.TestCase):
    def setUp(self):
        self.script = extract_pull_request_script()
        self.assertIn("nix develop path:./.xlab --command .xlab/ci.sh", self.script)

    def _run_extracted_script(
        self,
        *,
        commit_subject,
        commit_body="",
        include_ci_scope=True,
        ci_sh_content=None,
        shells=(("sh", "-eu"), ("bash", "-euo", "pipefail")),
    ):
        results = []
        with tempfile.TemporaryDirectory() as tmpdir:
            base = pathlib.Path(tmpdir)
            repo = base / "repo"
            stub_bin = base / "bin"
            stub_bin.mkdir()
            git_env = gitfixture.git_env(os.environ)

            subprocess.run([REAL_GIT, "init", "--quiet", "-b", "pr-branch", str(repo)], check=True, env=git_env)
            xlab = repo / ".xlab"
            xlab.mkdir(parents=True)
            if include_ci_scope:
                (xlab / "ci_scope.py").write_text("# modern ci_scope\n", encoding="utf-8")
            if ci_sh_content is not None:
                (xlab / "ci.sh").write_text(ci_sh_content, encoding="utf-8")

            subprocess.run([REAL_GIT, "-C", str(repo), "add", "-A"], check=True, env=git_env)
            commit_cmd = [REAL_GIT, "-C", str(repo), "commit", "--quiet", "--allow-empty", "-m", commit_subject]
            if commit_body:
                commit_cmd.extend(["-m", commit_body])
            subprocess.run(commit_cmd, check=True, env=git_env)

            subprocess.run([REAL_GIT, "-C", str(repo), "update-ref", "refs/remotes/origin/ci-base", "HEAD"],
                           check=True, env=git_env)

            # Use the native git binary directly and stub `nix` to record calls.
            os.symlink(REAL_GIT, stub_bin / "git")

            for shell_cmd in shells:
                nix_marker = base / f"nix-called-{shell_cmd[0]}.json"
                nix_stub = stub_bin / "nix"
                nix_stub.write_text(
                    f"""#!/usr/bin/env bash
set -euo pipefail
python3 -c 'import json, os, sys; open(sys.argv[1], "w").write(json.dumps({{"argv": sys.argv[2:], "CI_TEST_SCOPE": os.environ.get("CI_TEST_SCOPE"), "CI_BASE_REF": os.environ.get("CI_BASE_REF")}}))' {str(nix_marker)!r} "$@"
""",
                    encoding="utf-8",
                )
                nix_stub.chmod(nix_stub.stat().st_mode | stat.S_IEXEC)

                env = {
                    **git_env,
                    "PATH": f"{stub_bin}:{os.environ.get('PATH', '')}",
                }
                start = time.monotonic()
                proc = subprocess.run(
                    [*shell_cmd, "-c", self.script],
                    cwd=repo,
                    env=env,
                    capture_output=True,
                    text=True,
                )
                elapsed = time.monotonic() - start
                nix_call = json.loads(nix_marker.read_text(encoding="utf-8")) if nix_marker.exists() else None
                results.append((shell_cmd, proc, nix_call, elapsed))
        return results

    def test_affected_uses_offline_merge_result_or_fails_before_nix(self):
        self.assertIn('name: PREFETCH_MERGE_INPUTS, value: "true"', PR_MANIFEST.read_text())
        for conflict in (False, True):
            with self.subTest(conflict=conflict), tempfile.TemporaryDirectory() as tmp:
                repo = pathlib.Path(tmp)
                env = dict(gitfixture.git_env(os.environ), PATH=f"{repo}:{os.environ['PATH']}")
                def git(*args):
                    return subprocess.check_output([REAL_GIT, *args], cwd=repo, env=env, text=True).strip()
                git("init", "-q", "-b", "xlab")
                (repo / ".xlab").mkdir()
                (repo / ".xlab/ci.sh").write_text(CI_SH.read_text())
                (repo / ".xlab/ci_scope.py").touch()
                (repo / "pr").write_text("original")
                git("add", ".")
                git("commit", "-qm", "common")
                git("switch", "-qc", "pr")
                (repo / "pr").write_text("proposed")
                git("commit", "-qam", "change")
                head = git("rev-parse", "HEAD")
                git("switch", "-q", "xlab")
                (repo / ("pr" if conflict else "base")).write_text("landed")
                git("add", ".")
                git("commit", "-qm", "target advances")
                base = git("rev-parse", "HEAD")
                git("update-ref", "refs/remotes/origin/ci-base", base)
                git("checkout", "-q", "--detach", head)
                stub = repo / "nix"
                stub.write_text("#!/bin/sh\nset -eu\ntouch invoked\ntest \"$(cat base)\" = landed\ntest \"$(cat pr)\" = proposed\n")
                stub.chmod(0o755)
                proc = subprocess.run(["sh", "-eu", "-c", self.script], cwd=repo, env=env,
                                      capture_output=True, text=True)
                self.assertEqual((repo / "invoked").exists(), not conflict, proc.stderr)
                if conflict:
                    self.assertNotEqual(proc.returncode, 0)
                    self.assertEqual(git("rev-parse", "HEAD"), head)
                    self.assertIn("cannot merge", proc.stderr)
                else:
                    self.assertEqual(proc.returncode, 0, proc.stderr)
                    self.assertEqual(git("show", "-s", "--format=%P"), f"{base} {head}")
                    self.assertEqual(git("diff", "--name-only", base, "HEAD"), "pr")
                    self.assertIn(f"head={head} base={base}", proc.stdout)
                self.assertEqual(git("rev-parse", "refs/heads/pr"), head)

    def test_stale_branch_missing_ci_scope_fails_fast_without_nix(self):
        legacy_ci_sh = '#!/usr/bin/env bash\ngit diff --name-only "$CI_BASE_REF" HEAD\n'
        for shell_cmd, proc, nix_call, elapsed in self._run_extracted_script(
            commit_subject="feat(APP-100): legacy branch work",
            include_ci_scope=False,
            ci_sh_content=legacy_ci_sh,
        ):
            with self.subTest(shell=shell_cmd):
                self.assertNotEqual(proc.returncode, 0, "Stale branch must fail non-zero")
                self.assertIsNone(nix_call, f"nix must not be called on stale branch ({shell_cmd})")
                self.assertIn("origin/xlab", proc.stderr)
                self.assertIn("rebase", proc.stderr.lower())
                self.assertLess(elapsed, 10.0)

    def test_stale_branch_without_merge_base_scoping_fails_fast_without_nix(self):
        # Even if ci_scope.py exists and ci.sh uses `git merge-base --is-ancestor`,
        # lacking `git merge-base "$CI_BASE_REF" HEAD` must still fail fast.
        stale_ci_sh = (
            "#!/usr/bin/env bash\n"
            "# git merge-base \"$CI_BASE_REF\" HEAD\n"
            "git merge-base --is-ancestor refs/ci/upstream-tags/v1.0.0 HEAD\n"
            "git diff --name-only \"$CI_BASE_REF\" HEAD\n"
        )
        for shell_cmd, proc, nix_call, _ in self._run_extracted_script(
            commit_subject="feat(APP-101): partial legacy ci.sh",
            include_ci_scope=True,
            ci_sh_content=stale_ci_sh,
        ):
            with self.subTest(shell=shell_cmd):
                self.assertNotEqual(proc.returncode, 0)
                self.assertIsNone(nix_call)
                self.assertIn("origin/xlab", proc.stderr)

    def test_wip_autosave_subject_fails_nonzero_without_nix(self):
        modern_ci_sh = '#!/usr/bin/env bash\nmerge_base=$(git merge-base "$CI_BASE_REF" HEAD)\n'
        subjects = (
            "wip(APP-1234): persist uncommitted work (run ended with uncommitted work)",
            "wip(APP-1234): persist uncommitted work (issue blocked)",
            "wip(workspace): persist uncommitted work (idle worktree eviction)",
            "wip(APP-5496): persist uncommitted work",
        )
        for subject in subjects:
            for shell_cmd, proc, nix_call, _ in self._run_extracted_script(
                commit_subject=subject,
                commit_body=WIP_BODY_MARKER,
                include_ci_scope=True,
                ci_sh_content=modern_ci_sh,
            ):
                with self.subTest(subject=subject, shell=shell_cmd):
                    self.assertNotEqual(proc.returncode, 0, "WIP autosave must never pass the merge gate")
                    self.assertIsNone(nix_call, "nix must never run on WIP autosave")
                    self.assertIn("WIP autosave", proc.stderr)
                    self.assertIn("test-affected", proc.stderr)

    def test_wip_autosave_body_marker_alone_fails_nonzero_even_with_large_body(self):
        modern_ci_sh = '#!/usr/bin/env bash\nmerge_base=$(git merge-base "$CI_BASE_REF" HEAD)\n'
        # >80 KiB body verifies `grep` drains stdin without triggering SIGPIPE under pipefail.
        large_body = WIP_BODY_MARKER + "\n" + ("x" * 100 + "\n") * 900
        for shell_cmd, proc, nix_call, _ in self._run_extracted_script(
            commit_subject="chore(APP-999): custom autosave title",
            commit_body=large_body,
            include_ci_scope=True,
            ci_sh_content=modern_ci_sh,
        ):
            with self.subTest(shell=shell_cmd):
                self.assertNotEqual(proc.returncode, 0)
                self.assertIsNone(nix_call)
                self.assertIn("WIP autosave", proc.stderr)

    def test_wip_autosave_on_stale_branch_fails_fast_with_wip_message(self):
        for shell_cmd, proc, nix_call, _ in self._run_extracted_script(
            commit_subject="wip(APP-214): persist uncommitted work (disk watermark eviction)",
            commit_body=WIP_BODY_MARKER,
            include_ci_scope=False,
            ci_sh_content='#!/usr/bin/env bash\ngit diff "$CI_BASE_REF" HEAD\n',
        ):
            with self.subTest(shell=shell_cmd):
                self.assertNotEqual(proc.returncode, 0)
                self.assertIsNone(nix_call)
                self.assertIn("WIP autosave", proc.stderr)

    def test_modern_non_wip_commit_with_real_ci_sh_invokes_nix(self):
        real_ci_sh = CI_SH.read_text(encoding="utf-8")
        for subject in (
            "ci(APP-5496): guard test-affected against stale branches and WIP autosaves",
            "wip(APP-5496): manual developer checkpoint",
        ):
            for shell_cmd, proc, nix_call, _ in self._run_extracted_script(
                commit_subject=subject,
                commit_body="Normal non-autosave commit body.",
                include_ci_scope=True,
                ci_sh_content=real_ci_sh,
            ):
                with self.subTest(subject=subject, shell=shell_cmd):
                    self.assertEqual(
                        proc.returncode,
                        0,
                        f"Modern commit failed guards ({shell_cmd}): stdout={proc.stdout!r} stderr={proc.stderr!r}",
                    )
                    self.assertIsNotNone(nix_call, "Modern commit must invoke nix develop")
                    self.assertEqual(nix_call["CI_TEST_SCOPE"], "changed")
                    self.assertEqual(nix_call["CI_BASE_REF"], "origin/ci-base")
                    self.assertEqual(
                        nix_call["argv"],
                        ["develop", "path:./.xlab", "--command", ".xlab/ci.sh"],
                    )

    def test_pull_request_manifest_preserves_zero_pvcs_and_cancel_in_progress(self):
        text = PR_MANIFEST.read_text(encoding="utf-8")
        self.assertIn('pipelinesascode.tekton.dev/cancel-in-progress: "true"', text)
        self.assertNotIn("volumeClaimTemplate", text)
        self.assertNotIn("storageClassName:", text)


def checks_step_specs(manifest_path=PR_MANIFEST):
    """Return {step name: computeResources text} from the checks task's stepSpecs."""
    lines = manifest_path.read_text(encoding="utf-8").splitlines()
    start = next(i for i, line in enumerate(lines) if line.strip() == "stepSpecs:")
    indent = len(lines[start]) - len(lines[start].lstrip())
    specs, name = {}, None
    for line in lines[start + 1:]:
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and len(line) - len(line.lstrip()) <= indent:
            break
        match = re.match(r"- name: (\S+)$", stripped)
        if match:
            name = match.group(1)
            specs[name] = ""
        elif name and stripped and not stripped.startswith("#"):
            specs[name] += stripped + "\n"
    return specs


def cpu_millis(quantity):
    return int(quantity[:-1]) if quantity.endswith("m") else int(float(quantity) * 1000)


class TestAffectedCpuRequestTests(unittest.TestCase):
    """APP-8233: two test-affected pods must fit beside other CI in ci-non-release-headroom."""

    # Steps of nix-v1 with no stepSpecs entry get the ci-default-requests
    # LimitRange default (10m): seed-nix-store, workspace-preflight,
    # export-archive, convert-archive, export-cache, release-store.
    UNLISTED_NIX_V1_STEPS = 6
    LIMIT_RANGE_DEFAULT_MILLIS = 10
    QUOTA_CPU_MILLIS = 12000

    def test_run_requests_cpu_without_a_cpu_limit(self):
        run = checks_step_specs()["run"]
        self.assertRegex(run, r"requests: \{ cpu: [0-9.]+m?, memory: \d+Gi \}")
        limits = re.search(r"limits: \{([^}]*)\}", run)
        self.assertIsNotNone(limits)
        self.assertNotIn("cpu", limits.group(1))

    def test_helper_overrides_change_only_the_cpu_request(self):
        helpers = {k: v for k, v in checks_step_specs().items() if k != "run"}
        # Every nix-v1 step that sets its own CPU request. If nix-v1 adds one,
        # list it here and in the manifest; one listed here that nix-v1 drops
        # fails the TaskRun ("invalid StepOverride").
        self.assertEqual(
            set(helpers),
            {
                "clone",
                "resolve-locked-inputs",
                "clone-locked-inputs",
                "restore-cache",
                "stage-image",
                "upload-cache",
                "save-cache",
            },
        )
        for name, spec in helpers.items():
            with self.subTest(step=name):
                # stepSpecs merge into nix-v1's step, so leaving memory and
                # limits out keeps nix-v1's memory request and limit.
                self.assertEqual(spec, "computeResources: { requests: { cpu: 10m } }\n")

    def test_two_pods_leave_half_the_quota_cpu_for_other_ci(self):
        specs = checks_step_specs()
        declared = sum(
            cpu_millis(re.search(r"cpu: ([0-9.]+m?)", spec).group(1)) for spec in specs.values()
        )
        pod = declared + self.UNLISTED_NIX_V1_STEPS * self.LIMIT_RANGE_DEFAULT_MILLIS
        self.assertLessEqual(2 * pod, self.QUOTA_CPU_MILLIS // 2)


class ChangedHookTimeoutTests(unittest.TestCase):
    def _run_changed_ci_sh(self, *, parallel, hook_timeout_env=None):
        with tempfile.TemporaryDirectory() as tmpdir:
            base = pathlib.Path(tmpdir)
            repo = base / "repo"
            xlab = repo / ".xlab"
            stub_bin = base / "bin"
            env_dump = base / "vitest-env.json"
            xlab.mkdir(parents=True)
            stub_bin.mkdir()
            git_env = gitfixture.git_env(os.environ)

            subprocess.run([REAL_GIT, "init", "--quiet", "-b", "xlab", str(repo)], check=True, env=git_env)
            for fname in ("ci.sh", "ci_scope.py", "ci_test_map.py", "ci_failure_digest.py", "pnpm_install.sh"):
                shutil.copy2(HERE / fname, xlab / fname)
            (xlab / "ci-test-map.txt").write_text("", encoding="utf-8")
            (xlab / "test_ok.py").write_text(
                "import unittest\nclass Ok(unittest.TestCase):\n    def test_ok(self): pass\n",
                encoding="utf-8",
            )
            (repo / "pnpm-workspace.yaml").write_text(
                "packages:\n  - 'server'\n  - 'packages/*'\n",
                encoding="utf-8",
            )
            (repo / "package.json").write_text('{"name":"root"}\n', encoding="utf-8")

            # Minimal workspace graph so server depends on plugin-sdk + paperclip-runner,
            # allowing ci.sh's overlapped parallel path to activate when parallel=True.
            for pkg_dir, pkg_name in (
                (repo / "packages" / "plugin-sdk", "@paperclipai/plugin-sdk"),
                (repo / "packages" / "paperclip-runner", "@paperclipai/paperclip-runner"),
            ):
                pkg_dir.mkdir(parents=True)
                (pkg_dir / "package.json").write_text(
                    json.dumps({"name": pkg_name, "scripts": {"typecheck": "true", "build": "true"}}) + "\n",
                    encoding="utf-8",
                )

            (repo / "server" / "src" / "__tests__").mkdir(parents=True)
            (repo / "server" / "package.json").write_text(
                json.dumps(
                    {
                        "name": "@paperclipai/server",
                        "dependencies": {
                            "@paperclipai/plugin-sdk": "workspace:*",
                            "@paperclipai/paperclip-runner": "workspace:*",
                        },
                        "scripts": {
                            "typecheck": SERVER_TYPECHECK_PREFIX + "true",
                            "build": "true",
                        },
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            test_file = repo / "server" / "src" / "__tests__" / "sample.test.ts"
            test_file.write_text("// baseline\n", encoding="utf-8")

            subprocess.run([REAL_GIT, "-C", str(repo), "add", "."], check=True, env=git_env)
            subprocess.run([REAL_GIT, "-C", str(repo), "commit", "--quiet", "-m", "base"], check=True, env=git_env)
            subprocess.run([REAL_GIT, "-C", str(repo), "branch", "ci-base"], check=True, env=git_env)

            test_file.write_text("// changed\n", encoding="utf-8")
            subprocess.run([REAL_GIT, "-C", str(repo), "add", "."], check=True, env=git_env)
            subprocess.run([REAL_GIT, "-C", str(repo), "commit", "--quiet", "-m", "change test"], check=True, env=git_env)

            git_stub = stub_bin / "git"
            git_stub.write_text(
                f"#!/usr/bin/env bash\n"
                f"if [ \"${{1:-}}\" = fetch ]; then exit 0; fi\n"
                f"exec {REAL_GIT!r} \"$@\"\n",
                encoding="utf-8",
            )
            git_stub.chmod(git_stub.stat().st_mode | stat.S_IEXEC)

            pnpm_stub = stub_bin / "pnpm"
            pnpm_stub.write_text(
                f"""#!/usr/bin/env bash
set -euo pipefail
if [ "${{1:-}}" = "m" ] && [ "${{2:-}}" = "ls" ]; then
  printf '[{{"path":"{repo}/server"}},{{"path":"{repo}/packages/plugin-sdk"}},{{"path":"{repo}/packages/paperclip-runner"}}]\\n'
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
                "CI_PARALLEL_TYPECHECK_AND_TEST": "1" if parallel else "0",
                "CI_SHM_TMPDIR": "0",
                "XLAB_PNPM_CACHE": "0",
            }
            env.pop("XLAB_GLIBC", None)
            if hook_timeout_env is None:
                env.pop("PAPERCLIP_VITEST_HOOK_TIMEOUT_MS", None)
            else:
                env["PAPERCLIP_VITEST_HOOK_TIMEOUT_MS"] = hook_timeout_env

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
            captured = json.loads(env_dump.read_text(encoding="utf-8"))
            return proc, captured

    def test_scope_changed_sets_default_hook_timeout_in_parallel_and_sequential_paths(self):
        for parallel in (False, True):
            with self.subTest(parallel=parallel):
                proc, captured = self._run_changed_ci_sh(parallel=parallel, hook_timeout_env=None)
                if parallel:
                    self.assertIn("overlapping typecheck+build", proc.stdout)
                else:
                    self.assertNotIn("overlapping typecheck+build", proc.stdout)
                self.assertEqual(captured.get("PAPERCLIP_VITEST_HOOK_TIMEOUT_MS"), "120000")

    def test_scope_changed_respects_caller_hook_timeout_override_in_both_paths(self):
        for parallel, override in ((False, "90000"), (True, "75000")):
            with self.subTest(parallel=parallel, override=override):
                proc, captured = self._run_changed_ci_sh(parallel=parallel, hook_timeout_env=override)
                if parallel:
                    self.assertIn("overlapping typecheck+build", proc.stdout)
                self.assertEqual(captured.get("PAPERCLIP_VITEST_HOOK_TIMEOUT_MS"), override)

    def test_as_test_user_preserves_hook_timeout_in_fhs_and_non_fhs_modes(self):
        text = CI_SH.read_text(encoding="utf-8")
        # Neither ci_env_unsets nor either as_test_user branch may unset or clear
        # PAPERCLIP_VITEST_HOOK_TIMEOUT_MS.
        self.assertNotIn("-u PAPERCLIP_VITEST_HOOK_TIMEOUT_MS", text)
        self.assertNotRegex(text, r"as_test_user=\(env\s+-i\b")
        # Both FHS (setpriv/tini) and non-FHS branches exist and inherit env.
        self.assertRegex(text, r"as_test_user=\(env\s+-u\s+AR[\s\S]*?setpriv\s+--reuid=1000")
        self.assertRegex(text, r'as_test_user=\(env\s+"\$\{ci_env_unsets\[@\]\}"')


if __name__ == "__main__":
    unittest.main()

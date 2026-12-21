"""Contract & git-resolution tests for merge-queue triggers on required Tekton checks.

Verifies `.tekton/pull-request.yaml` (`test-affected-`) and
`.tekton/fork-guard.yaml` (`fork-guard-`):
  1. Both manifests declare the exact PaC-verified `on-cel-expression` trigger
     (ready PRs targeting any branch including stacked PRs, `/retest`/`/test`
     comments via `has(body.pull_request)`, and `gh-readonly-queue/xlab/*`
     merge-queue pushes) and drop legacy `on-event` / `on-target-branch`
     annotations.
  2. Both manifests preserve PaC & cluster admission invariants
     (`cancel-in-progress: "true"`, `target-namespace: tekton-buildkit`, zero
     PVCs, central `tekton-buildkit/nix-v1` with `git-auth` only in
     `basic-auth`, `serviceAccountName: default`, no `$(steps.step-*.results.*)`).
  3. `ADDITIONAL_REFSPECS` explicitly fetches `+refs/heads/xlab:refs/remotes/origin/ci-base`
     so both `.xlab/ci_scope.py` and `.xlab/fork_guard.py` diff merge-queue
     commits against `xlab` rather than against `gh-readonly-queue/xlab/*`.

python3 -m unittest discover -s .xlab -p 'test_*.py'
"""

import os
import pathlib
import re
import subprocess
import sys
import tarfile
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parent
TEKTON = REPO / ".tekton"

sys.path.insert(0, str(HERE))
import ci_scope  # noqa: E402
import gitfixture  # noqa: E402
import xlab_test_git  # noqa: E402

REAL_GIT = xlab_test_git.real_git()
GIT_ENV = gitfixture.git_env({**os.environ, "FORK_GUARD_NO_FETCH": "1"})

REQUIRED_CHECK_MANIFESTS = (
    "pull-request.yaml",
    "fork-guard.yaml",
)

EXPECTED_ON_CEL_EXPRESSION = (
    '(event == "pull_request"'
    " && !(has(body.pull_request) && body.pull_request.draft))"
    ' || (event == "push" && target_branch.matches("^(refs/heads/)?gh-readonly-queue/xlab/"))'
)
EXPECTED_BASE_REFSPEC = "+refs/heads/xlab:refs/remotes/origin/ci-base"

ON_CEL_BLOCK_RE = re.compile(
    r"^\s*pipelinesascode\.tekton\.dev/on-cel-expression:\s*\|\s*\n(?P<expr>[ \t]+\S[^\n]*)\n",
    re.MULTILINE,
)
ADDITIONAL_REFSPECS_RE = re.compile(
    r"^\s*-\s*name:\s*ADDITIONAL_REFSPECS\s*\n\s*value:\s*['\"]?([^'\"\n]+)['\"]?\s*$",
    re.MULTILINE,
)
STEP_RESULT_PREFIX_RE = re.compile(r"\$\(steps\.step-[^.)]+\.results\.[^)]+\)")


def run_git(cwd, *args):
    return subprocess.run(
        [REAL_GIT, "-C", str(cwd), *args],
        env=GIT_ENV,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


class TektonMergeQueueContractTest(unittest.TestCase):
    def test_fork_guard_has_room_for_its_queue_and_script_budgets(self):
        text = (TEKTON / "fork-guard.yaml").read_text(encoding="utf-8")
        pipeline = re.search(r"^    pipeline: (\d+)m$", text, re.M)
        task = re.search(r"^      - name: guard\n        timeout: (\d+)m$", text, re.M)
        script = re.search(r"timeout --kill-after=1m (\d+)m\s", text)
        self.assertIsNotNone(pipeline)
        self.assertIsNotNone(task, "guard would inherit Tekton's 60 minute default")
        self.assertIsNotNone(script)
        self.assertGreaterEqual(int(task[1]), 180 + 5 + int(script[1]) + 1)
        self.assertLessEqual(int(task[1]), int(pipeline[1]))

    def test_required_check_manifests_use_merge_queue_cel_and_contracts(self):
        expressions = {}
        for filename in REQUIRED_CHECK_MANIFESTS:
            with self.subTest(manifest=filename):
                text = (TEKTON / filename).read_text(encoding="utf-8")

                # Exact PaC-verified on-cel-expression replaces on-event / on-target-branch.
                matches = ON_CEL_BLOCK_RE.findall(text)
                self.assertEqual(len(matches), 1, f"{filename}: expected one on-cel-expression block")
                expr = matches[0].strip()
                self.assertEqual(expr, EXPECTED_ON_CEL_EXPRESSION)
                self.assertNotIn("pipelinesascode.tekton.dev/on-event:", text)
                self.assertNotIn("pipelinesascode.tekton.dev/on-target-branch:", text)

                # PaC & cluster admission invariants.
                self.assertIn('pipelinesascode.tekton.dev/cancel-in-progress: "true"', text)
                self.assertIn("pipelinesascode.tekton.dev/target-namespace: tekton-buildkit", text)
                self.assertNotIn("volumeClaimTemplate", text)
                self.assertNotIn("storageClassName:", text)
                self.assertIsNone(STEP_RESULT_PREFIX_RE.search(text))
                self.assertIn("serviceAccountName: default", text)
                self.assertIn("{ name: name, value: nix-v1 }", text)
                self.assertIn("{ name: namespace, value: tekton-buildkit }", text)
                self.assertIn("{ name: basic-auth, workspace: git-auth }", text)

                # ADDITIONAL_REFSPECS must pin xlab explicitly, never $(params.target-branch).
                refspecs = ADDITIONAL_REFSPECS_RE.findall(text)
                self.assertEqual(refspecs, [EXPECTED_BASE_REFSPEC])
                self.assertNotIn("$(params.target-branch)", text)

                expressions[filename] = expr

        # Both required checks must share the exact same trigger expression.
        self.assertEqual(expressions["pull-request.yaml"], expressions["fork-guard.yaml"])

    def test_checks_task_has_room_for_the_existing_script_and_queue_budgets(self):
        # An omitted task timeout gives each TaskRun the controller's 60m
        # default even when the containing PipelineRun allows much longer.
        text = (TEKTON / "pull-request.yaml").read_text(encoding="utf-8")
        pipeline = re.search(r"^    pipeline: (\d+)m$", text, re.M)
        task = re.search(r"^      - name: checks\n        timeout: (\d+)m$", text, re.M)
        script = re.search(r"timeout --kill-after=1m (\d+)m\s", text)
        self.assertIsNotNone(pipeline)
        self.assertIsNotNone(task, "checks would inherit Tekton's 60 minute default")
        self.assertIsNotNone(script)
        # Allow three hours pending, a five-minute clone and kill grace.
        self.assertGreaterEqual(int(task[1]), 180 + 5 + int(script[1]) + 1)
        self.assertLessEqual(int(task[1]), int(pipeline[1]))

    def test_pull_request_and_fork_guard_use_origin_ci_base(self):
        pr_text = (TEKTON / "pull-request.yaml").read_text(encoding="utf-8")
        self.assertIn("CI_TEST_SCOPE=changed CI_BASE_REF=origin/ci-base", pr_text)

        fg_text = (TEKTON / "fork-guard.yaml").read_text(encoding="utf-8")
        self.assertIn("git archive origin/ci-base .xlab | tar -x -C", fg_text)
        self.assertIn('fork_guard.py" check origin/ci-base HEAD', fg_text)


class MergeQueueBaseRefResolutionTest(unittest.TestCase):
    """Simulate nix-v1's git-clone ADDITIONAL_REFSPECS on a gh-readonly-queue/xlab/* push."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)
        self.origin = self.root / "origin.git"
        run_git(self.root, "init", "--quiet", "--bare", str(self.origin))
        # Local receive-pack does not inherit the client’s Git configuration.
        run_git(self.origin, "config", "--local", "receive.autoGC", "false")

        # Build a realistic seed repo with xlab containing .xlab/fork_guard.py,
        # .xlab/fork-guard-denylist.txt, pnpm-workspace.yaml, and a package.
        seed = self.root / "seed"
        run_git(self.root, "init", "--quiet", "-b", "xlab", str(seed))
        self._write(seed, "pnpm-workspace.yaml", "packages:\n  - packages/*\n")
        self._write(
            seed,
            "packages/shared/package.json",
            '{"name": "@paperclipai/shared", "scripts": {"typecheck": "true", "build": "true"}}\n',
        )
        self._write(seed, "packages/shared/src/index.ts", "export const ok = 1;\n")
        self._write(seed, ".xlab/fork_guard.py", (HERE / "fork_guard.py").read_text(encoding="utf-8"))
        self._write(seed, ".xlab/fork-guard-denylist.txt", "xlab-secret-deploy\n")
        run_git(seed, "add", "-A")
        run_git(seed, "commit", "--quiet", "-m", "base xlab")
        self.xlab_sha = run_git(seed, "rev-parse", "HEAD")
        run_git(seed, "remote", "add", "origin", str(self.origin))
        run_git(seed, "push", "--quiet", "origin", "xlab:refs/heads/xlab")
        self.seed = seed

    def _write(self, repo, rel, content):
        path = repo / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")

    def _clone_like_nix_v1(self, checkout_dir, revision, manifest_name):
        refspecs = ADDITIONAL_REFSPECS_RE.findall((TEKTON / manifest_name).read_text(encoding="utf-8"))
        self.assertEqual(refspecs, [EXPECTED_BASE_REFSPEC])
        run_git(self.root, "init", "--quiet", str(checkout_dir))
        run_git(checkout_dir, "remote", "add", "origin", str(self.origin))
        run_git(checkout_dir, "fetch", "--quiet", "--no-tags", "origin", revision, refspecs[0])
        run_git(checkout_dir, "checkout", "--quiet", "--detach", revision)

    def _extract_trusted_xlab_and_run_fork_guard(self, checkout_dir):
        """Run fork_guard.py from origin/ci-base exactly as .tekton/fork-guard.yaml does."""
        trusted = self.root / f"trusted-{checkout_dir.name}"
        trusted.mkdir()
        archive = subprocess.run(
            [REAL_GIT, "-C", str(checkout_dir), "archive", "origin/ci-base", ".xlab"],
            env=GIT_ENV,
            check=True,
            capture_output=True,
        ).stdout
        with tempfile.NamedTemporaryFile(suffix=".tar") as tf:
            tf.write(archive)
            tf.flush()
            with tarfile.open(tf.name) as tar:
                if hasattr(tarfile, "data_filter"):
                    tar.extractall(trusted, filter="data")
                else:
                    tar.extractall(trusted)
        return subprocess.run(
            [sys.executable, "-I", str(trusted / ".xlab" / "fork_guard.py"), "check", "origin/ci-base", "HEAD"],
            cwd=checkout_dir,
            env=GIT_ENV,
            capture_output=True,
            text=True,
        )

    def test_merge_queue_push_resolves_xlab_base_for_ci_scope_and_fork_guard(self):
        # Create a valid PR commit merged onto xlab on a gh-readonly-queue/xlab/* ref.
        run_git(self.seed, "checkout", "--quiet", "-b", "pr-good", self.xlab_sha)
        self._write(self.seed, "packages/shared/src/index.ts", "export const ok = 2;\n")
        self._write(
            self.seed,
            ".xlab/patches/good-change.md",
            "# Good change\n\n- Branch: `fix/good-change` ([#42](https://example.invalid/42))\n"
            "- Disposition: keep-minimal\n"
            "- Upstream status: Not yet offered\n\nGeneric fix.\n",
        )
        run_git(self.seed, "add", "-A")
        run_git(self.seed, "commit", "--quiet", "-m", "good PR")
        pr_sha = run_git(self.seed, "rev-parse", "HEAD")

        # Simulate GitHub merge queue creating a merge commit on gh-readonly-queue/xlab/pr-42-<sha>.
        run_git(self.seed, "checkout", "--quiet", "--detach", self.xlab_sha)
        run_git(self.seed, "merge", "--quiet", "--no-ff", "-m", "Merge pull request #42", pr_sha)
        mq_sha = run_git(self.seed, "rev-parse", "HEAD")
        mq_ref = f"refs/heads/gh-readonly-queue/xlab/pr-42-{mq_sha[:12]}"
        run_git(self.seed, "push", "--quiet", "origin", f"HEAD:{mq_ref}")

        # 1. pull-request.yaml (test-affected-): origin/ci-base resolves to xlab,
        #    so ci_scope sees packages/shared/src/index.ts and scopes @paperclipai/shared.
        pr_checkout = self.root / "checkout-pr"
        self._clone_like_nix_v1(pr_checkout, mq_sha, "pull-request.yaml")
        self.assertEqual(run_git(pr_checkout, "rev-parse", "origin/ci-base"), self.xlab_sha)
        self.assertEqual(run_git(pr_checkout, "rev-parse", "HEAD"), mq_sha)
        self.assertNotEqual(self.xlab_sha, mq_sha)
        merge_base = run_git(pr_checkout, "merge-base", "origin/ci-base", "HEAD")
        self.assertEqual(merge_base, self.xlab_sha)

        changed = run_git(pr_checkout, "diff", "--name-only", "--no-renames", merge_base, "HEAD").splitlines()
        self.assertEqual(sorted(changed), [".xlab/patches/good-change.md", "packages/shared/src/index.ts"])
        packages = ci_scope.discover_workspaces(pr_checkout)
        plan = ci_scope.plan_scope(changed, packages, repo_root=pr_checkout)
        self.assertEqual(plan["mode"], "scoped")
        self.assertEqual(plan["affected_packages"], ["@paperclipai/shared"])

        # 2. fork-guard.yaml: extracts trusted .xlab from xlab (origin/ci-base) and passes.
        fg_checkout = self.root / "checkout-fg-good"
        self._clone_like_nix_v1(fg_checkout, mq_sha, "fork-guard.yaml")
        self.assertEqual(run_git(fg_checkout, "rev-parse", "origin/ci-base"), self.xlab_sha)
        res = self._extract_trusted_xlab_and_run_fork_guard(fg_checkout)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)

    def test_fork_guard_on_merge_queue_reads_trusted_denylist_from_xlab(self):
        # A malicious/broken PR in the merge queue empties .xlab/fork-guard-denylist.txt
        # and introduces a forbidden deployment term without a patch record.
        run_git(self.seed, "checkout", "--quiet", "-b", "pr-bad", self.xlab_sha)
        self._write(self.seed, ".xlab/fork-guard-denylist.txt", "")
        self._write(self.seed, "packages/shared/src/index.ts", "export const host = 'xlab-secret-deploy';\n")
        run_git(self.seed, "add", "-A")
        run_git(self.seed, "commit", "--quiet", "-m", "bad PR")
        bad_sha = run_git(self.seed, "rev-parse", "HEAD")

        run_git(self.seed, "checkout", "--quiet", "--detach", self.xlab_sha)
        run_git(self.seed, "merge", "--quiet", "--no-ff", "-m", "Merge pull request #99", bad_sha)
        mq_bad_sha = run_git(self.seed, "rev-parse", "HEAD")
        run_git(
            self.seed,
            "push",
            "--quiet",
            "origin",
            f"HEAD:refs/heads/gh-readonly-queue/xlab/pr-99-{mq_bad_sha[:12]}",
        )

        fg_checkout = self.root / "checkout-fg-bad"
        self._clone_like_nix_v1(fg_checkout, mq_bad_sha, "fork-guard.yaml")
        self.assertEqual(run_git(fg_checkout, "rev-parse", "origin/ci-base"), self.xlab_sha)
        res = self._extract_trusted_xlab_and_run_fork_guard(fg_checkout)
        self.assertEqual(res.returncode, 1, res.stdout + res.stderr)
        self.assertIn("FAIL deployment names", res.stdout)
        self.assertIn("FAIL patch record", res.stdout)


if __name__ == "__main__":
    unittest.main()

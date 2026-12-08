"""Contract & git-resolution tests for merge-queue triggers on required Tekton checks.

Verifies `.tekton/pull-request.yaml` (`test-affected-`) and
`.tekton/fork-guard.yaml` (`fork-guard-`):
  1. `pipelinesascode.tekton.dev/on-cel-expression` triggers on ready PRs into
     `xlab`, `/retest` and `/test` PR comments (whose payload lacks
     `body.pull_request`), and GitHub merge-queue pushes
     (`gh-readonly-queue/xlab/*`, with or without `refs/heads/`), while
     excluding drafts, other target branches, and direct pushes to `xlab`.
  2. PaC & cluster admission invariants (`cancel-in-progress: "true"`, zero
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
import xlab_test_git  # noqa: E402

REAL_GIT = xlab_test_git.real_git()
GIT_ENV = {
    **os.environ,
    "GIT_AUTHOR_NAME": "t",
    "GIT_AUTHOR_EMAIL": "t@t",
    "GIT_COMMITTER_NAME": "t",
    "GIT_COMMITTER_EMAIL": "t@t",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": os.devnull,
    "FORK_GUARD_NO_FETCH": "1",
}

REQUIRED_CHECK_MANIFESTS = (
    "pull-request.yaml",
    "fork-guard.yaml",
)

STEP_RESULT_PREFIX_RE = re.compile(r"\$\(steps\.step-[^.)]+\.results\.[^)]+\)")


def _unquote(value):
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1]
    return value


def parse_annotations(yaml_text):
    """Extract metadata.annotations (inline and block scalars) using stdlib only."""
    lines = yaml_text.splitlines()
    annotations = {}
    in_metadata = False
    in_annotations = False
    ann_indent = None
    i = 0
    while i < len(lines):
        raw = lines[i]
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            i += 1
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        if indent == 0:
            in_metadata = stripped == "metadata:"
            in_annotations = False
            i += 1
            continue
        if in_metadata and not in_annotations:
            if stripped == "annotations:":
                in_annotations = True
                ann_indent = indent
            i += 1
            continue
        if in_annotations:
            if indent <= ann_indent:
                in_annotations = False
                continue
            key, sep, rest = stripped.partition(":")
            if not sep:
                i += 1
                continue
            key = key.strip()
            val = rest.strip()
            if val in ("|", "|-", "|+", ">", ">-", ">+"):
                block_lines = []
                j = i + 1
                block_indent = None
                while j < len(lines):
                    braw = lines[j]
                    if not braw.strip():
                        block_lines.append("")
                        j += 1
                        continue
                    bindent = len(braw) - len(braw.lstrip(" "))
                    if bindent <= indent:
                        break
                    if block_indent is None:
                        block_indent = bindent
                    block_lines.append(braw[block_indent:])
                    j += 1
                joined = " ".join(line.strip() for line in block_lines if line.strip())
                annotations[key] = joined
                i = j
                continue
            annotations[key] = _unquote(val)
        i += 1
    return annotations


def extract_additional_refspecs(yaml_text):
    """Return all ADDITIONAL_REFSPECS param values from a PipelineRun manifest."""
    lines = yaml_text.splitlines()
    values = []
    for idx, line in enumerate(lines):
        if re.match(r"^\s*-\s*name:\s*ADDITIONAL_REFSPECS\s*$", line):
            for nxt in lines[idx + 1:]:
                if not nxt.strip() or nxt.lstrip().startswith("#"):
                    continue
                m = re.match(r"^\s*value:\s*(.+?)\s*$", nxt)
                if m:
                    values.append(_unquote(m.group(1)))
                break
        else:
            m = re.match(r"^\s*-\s*\{\s*name:\s*ADDITIONAL_REFSPECS\s*,\s*value:\s*([^}]+)\}", line)
            if m:
                values.append(_unquote(m.group(1)))
    return values


# --- Minimal faithful CEL subset evaluator for PaC on-cel-expression --------

_CEL_TOKEN_RE = re.compile(
    r"""\s*(?:
        (?P<OR>\|\|)
        | (?P<AND>&&)
        | (?P<EQ>==)
        | (?P<NE>!=)
        | (?P<NOT>!)
        | (?P<LP>\()
        | (?P<RP>\))
        | (?P<LB>\[)
        | (?P<RB>\])
        | (?P<COMMA>,)
        | (?P<DOT>\.)
        | (?P<STR>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')
        | (?P<IDENT>[A-Za-z_][A-Za-z0-9_]*)
    )""",
    re.VERBOSE,
)


class CelEvalError(Exception):
    pass


def _tokenize_cel(expr):
    tokens = []
    pos = 0
    while pos < len(expr):
        if expr[pos].isspace():
            pos += 1
            continue
        m = _CEL_TOKEN_RE.match(expr, pos)
        if not m:
            raise CelEvalError(f"unexpected CEL token at {pos}: {expr[pos:]!r}")
        kind = m.lastgroup
        val = m.group(kind)
        if kind == "STR":
            val = bytes(val[1:-1], "utf-8").decode("unicode_escape")
        tokens.append((kind, val))
        pos = m.end()
    tokens.append(("EOF", ""))
    return tokens


class _CelParser:
    def __init__(self, tokens, ctx):
        self.tokens = tokens
        self.pos = 0
        self.ctx = ctx

    def peek(self):
        return self.tokens[self.pos]

    def consume(self, expected_kind=None, expected_val=None):
        kind, val = self.tokens[self.pos]
        if expected_kind is not None and kind != expected_kind:
            raise CelEvalError(f"expected {expected_kind}, got {kind} ({val!r})")
        if expected_val is not None and val != expected_val:
            raise CelEvalError(f"expected {expected_val!r}, got {val!r}")
        self.pos += 1
        return val

    def parse(self):
        result = self._parse_or()
        self.consume("EOF")
        return result

    def _parse_or(self):
        left = self._parse_and()
        while self.peek()[0] == "OR":
            self.consume("OR")
            # Short-circuit right-hand side just like CEL.
            if left:
                self._skip_expr_via_parse(self._parse_and_ast_only)
                left = True
            else:
                left = bool(self._parse_and())
        return left

    def _parse_and(self):
        left = self._parse_unary()
        while self.peek()[0] == "AND":
            self.consume("AND")
            if not left:
                self._skip_expr_via_parse(self._parse_unary_ast_only)
                left = False
            else:
                left = bool(self._parse_unary())
        return left

    def _skip_expr_via_parse(self, fn):
        fn()

    def _parse_and_ast_only(self):
        self._parse_unary_ast_only()
        while self.peek()[0] == "AND":
            self.consume("AND")
            self._parse_unary_ast_only()

    def _parse_unary_ast_only(self):
        if self.peek()[0] == "NOT":
            self.consume("NOT")
            self._parse_unary_ast_only()
            return
        self._parse_comparison_ast_only()

    def _parse_comparison_ast_only(self):
        self._parse_primary_ast_only()
        if self.peek()[0] in ("EQ", "NE") or self.peek() == ("IDENT", "in"):
            self.consume()
            self._parse_primary_ast_only()

    def _parse_primary_ast_only(self):
        kind, val = self.peek()
        if kind == "LP":
            self.consume("LP")
            self._parse_and_ast_only()
            while self.peek()[0] == "OR":
                self.consume("OR")
                self._parse_and_ast_only()
            self.consume("RP")
        elif kind == "LB":
            self.consume("LB")
            while self.peek()[0] != "RB":
                self._parse_primary_ast_only()
                if self.peek()[0] == "COMMA":
                    self.consume("COMMA")
            self.consume("RB")
        elif kind == "STR":
            self.consume("STR")
        elif kind == "IDENT":
            self.consume("IDENT")
            if self.peek()[0] == "LP":
                self.consume("LP")
                while self.peek()[0] != "RP":
                    self._parse_primary_ast_only()
                    if self.peek()[0] == "COMMA":
                        self.consume("COMMA")
                self.consume("RP")
        else:
            raise CelEvalError(f"unexpected token {kind} ({val!r})")
        while self.peek()[0] == "DOT":
            self.consume("DOT")
            self.consume("IDENT")
            if self.peek()[0] == "LP":
                self.consume("LP")
                while self.peek()[0] != "RP":
                    self._parse_primary_ast_only()
                    if self.peek()[0] == "COMMA":
                        self.consume("COMMA")
                self.consume("RP")

    def _parse_unary(self):
        if self.peek()[0] == "NOT":
            self.consume("NOT")
            return not bool(self._parse_unary())
        return self._parse_comparison()

    def _parse_comparison(self):
        left = self._parse_primary()
        kind, val = self.peek()
        if kind == "EQ":
            self.consume("EQ")
            return left == self._parse_primary()
        if kind == "NE":
            self.consume("NE")
            return left != self._parse_primary()
        if kind == "IDENT" and val == "in":
            self.consume("IDENT", "in")
            return left in self._parse_primary()
        return left

    def _parse_primary(self):
        kind, val = self.peek()
        if kind == "LP":
            self.consume("LP")
            result = self._parse_or()
            self.consume("RP")
        elif kind == "LB":
            self.consume("LB")
            items = []
            while self.peek()[0] != "RB":
                items.append(self._parse_primary())
                if self.peek()[0] == "COMMA":
                    self.consume("COMMA")
            self.consume("RB")
            result = items
        elif kind == "STR":
            result = self.consume("STR")
        elif kind == "IDENT":
            name = self.consume("IDENT")
            if name == "has" and self.peek()[0] == "LP":
                self.consume("LP")
                parts = [self.consume("IDENT")]
                while self.peek()[0] == "DOT":
                    self.consume("DOT")
                    parts.append(self.consume("IDENT"))
                self.consume("RP")
                cur = self.ctx
                ok = True
                for part in parts:
                    if isinstance(cur, dict) and part in cur:
                        cur = cur[part]
                    else:
                        ok = False
                        break
                result = ok
            elif name == "true":
                result = True
            elif name == "false":
                result = False
            else:
                if name not in self.ctx:
                    raise CelEvalError(f"unknown CEL variable {name!r}")
                result = self.ctx[name]
        else:
            raise CelEvalError(f"unexpected CEL token {kind} ({val!r})")

        while self.peek()[0] == "DOT":
            self.consume("DOT")
            attr = self.consume("IDENT")
            if self.peek()[0] == "LP":
                self.consume("LP")
                args = []
                while self.peek()[0] != "RP":
                    args.append(self._parse_primary())
                    if self.peek()[0] == "COMMA":
                        self.consume("COMMA")
                self.consume("RP")
                if attr == "matches":
                    if len(args) != 1 or not isinstance(result, str) or not isinstance(args[0], str):
                        raise CelEvalError(f"invalid matches() call on {result!r} with {args!r}")
                    result = re.search(args[0], result) is not None
                elif attr == "startsWith":
                    if len(args) != 1 or not isinstance(result, str) or not isinstance(args[0], str):
                        raise CelEvalError(f"invalid startsWith() call on {result!r} with {args!r}")
                    result = result.startswith(args[0])
                else:
                    raise CelEvalError(f"unsupported CEL method {attr!r}")
            else:
                if not isinstance(result, dict) or attr not in result:
                    raise CelEvalError(f"missing field {attr!r} on {result!r}")
                result = result[attr]
        return result


def eval_cel(expr, ctx):
    return bool(_CelParser(_tokenize_cel(expr), ctx).parse())


def run_git(cwd, *args):
    return subprocess.run(
        [REAL_GIT, "-C", str(cwd), *args],
        env=GIT_ENV,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


class TektonMergeQueueContractTest(unittest.TestCase):
    def test_required_check_manifests_use_merge_queue_cel_and_contracts(self):
        expressions = {}
        for filename in REQUIRED_CHECK_MANIFESTS:
            with self.subTest(manifest=filename):
                text = (TEKTON / filename).read_text(encoding="utf-8")
                annotations = parse_annotations(text)

                # on-cel-expression replaces legacy on-event / on-target-branch.
                self.assertIn("pipelinesascode.tekton.dev/on-cel-expression", annotations)
                self.assertNotIn("pipelinesascode.tekton.dev/on-event", annotations)
                self.assertNotIn("pipelinesascode.tekton.dev/on-target-branch", annotations)
                self.assertEqual(annotations.get("pipelinesascode.tekton.dev/cancel-in-progress"), "true")
                self.assertEqual(annotations.get("pipelinesascode.tekton.dev/target-namespace"), "tekton-buildkit")

                # Zero PVCs, no step- prefix result refs, central nix-v1 clone mode.
                self.assertNotIn("volumeClaimTemplate", text)
                self.assertNotIn("storageClassName:", text)
                self.assertIsNone(STEP_RESULT_PREFIX_RE.search(text))
                self.assertIn("serviceAccountName: default", text)
                self.assertIn("{ name: name, value: nix-v1 }", text)
                self.assertIn("{ name: namespace, value: tekton-buildkit }", text)
                self.assertIn("{ name: basic-auth, workspace: git-auth }", text)

                # ADDITIONAL_REFSPECS must pin xlab explicitly, never $(params.target-branch).
                refspecs = extract_additional_refspecs(text)
                self.assertEqual(refspecs, ["+refs/heads/xlab:refs/remotes/origin/ci-base"])
                self.assertNotIn("$(params.target-branch)", text)

                expressions[filename] = annotations["pipelinesascode.tekton.dev/on-cel-expression"]

        # Both required checks must have identical trigger conditions.
        self.assertEqual(expressions["pull-request.yaml"], expressions["fork-guard.yaml"])

    def test_pull_request_and_fork_guard_use_origin_ci_base(self):
        pr_text = (TEKTON / "pull-request.yaml").read_text(encoding="utf-8")
        self.assertIn("CI_TEST_SCOPE=changed CI_BASE_REF=origin/ci-base", pr_text)

        fg_text = (TEKTON / "fork-guard.yaml").read_text(encoding="utf-8")
        self.assertIn("git archive origin/ci-base .xlab | tar -x -C", fg_text)
        self.assertIn('fork_guard.py" check origin/ci-base HEAD', fg_text)

    def test_on_cel_expression_matches_expected_events(self):
        for filename in REQUIRED_CHECK_MANIFESTS:
            expr = parse_annotations((TEKTON / filename).read_text(encoding="utf-8"))[
                "pipelinesascode.tekton.dev/on-cel-expression"
            ]
            cases = [
                # (description, context, expected)
                (
                    "ready PR targeting xlab",
                    {"event": "pull_request", "target_branch": "xlab", "body": {"pull_request": {"draft": False}}},
                    True,
                ),
                (
                    "draft PR targeting xlab",
                    {"event": "pull_request", "target_branch": "xlab", "body": {"pull_request": {"draft": True}}},
                    False,
                ),
                (
                    "/retest comment on PR targeting xlab (no body.pull_request)",
                    {"event": "pull_request", "target_branch": "xlab", "body": {"comment": {"body": "/retest"}}},
                    True,
                ),
                (
                    "/test comment on PR targeting xlab (empty body)",
                    {"event": "pull_request", "target_branch": "xlab", "body": {}},
                    True,
                ),
                (
                    "ready PR targeting master",
                    {"event": "pull_request", "target_branch": "master", "body": {"pull_request": {"draft": False}}},
                    False,
                ),
                (
                    "merge-queue push with short branch ref",
                    {"event": "push", "target_branch": "gh-readonly-queue/xlab/pr-5395-0123456789ab", "body": {}},
                    True,
                ),
                (
                    "merge-queue push with full refs/heads/ prefix",
                    {
                        "event": "push",
                        "target_branch": "refs/heads/gh-readonly-queue/xlab/pr-5395-0123456789ab",
                        "body": {},
                    },
                    True,
                ),
                (
                    "direct push to xlab (short ref)",
                    {"event": "push", "target_branch": "xlab", "body": {}},
                    False,
                ),
                (
                    "direct push to refs/heads/xlab",
                    {"event": "push", "target_branch": "refs/heads/xlab", "body": {}},
                    False,
                ),
                (
                    "merge-queue push for main branch",
                    {"event": "push", "target_branch": "gh-readonly-queue/main/pr-1-abcdef", "body": {}},
                    False,
                ),
                (
                    "merge-queue push for sibling prefix xlab2",
                    {"event": "push", "target_branch": "refs/heads/gh-readonly-queue/xlab2/pr-1-abcdef", "body": {}},
                    False,
                ),
                (
                    "non-anchored gh-readonly-queue path",
                    {"event": "push", "target_branch": "feature/gh-readonly-queue/xlab/pr-1-abcdef", "body": {}},
                    False,
                ),
                (
                    "pull_request targeting merge-queue branch",
                    {
                        "event": "pull_request",
                        "target_branch": "gh-readonly-queue/xlab/pr-1-abcdef",
                        "body": {"pull_request": {"draft": False}},
                    },
                    False,
                ),
            ]
            for desc, ctx, expected in cases:
                with self.subTest(manifest=filename, case=desc):
                    self.assertEqual(eval_cel(expr, ctx), expected)

    def test_cel_evaluator_fails_closed_without_has_guard_on_comment_payload(self):
        unguarded = 'target_branch == "xlab" && event == "pull_request" && !body.pull_request.draft'
        with self.assertRaises(CelEvalError):
            eval_cel(
                unguarded,
                {"event": "pull_request", "target_branch": "xlab", "body": {"comment": {"body": "/retest"}}},
            )


class MergeQueueBaseRefResolutionTest(unittest.TestCase):
    """Simulate nix-v1's git-clone ADDITIONAL_REFSPECS on a gh-readonly-queue/xlab/* push."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)
        self.origin = self.root / "origin.git"
        run_git(self.root, "init", "--quiet", "--bare", str(self.origin))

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
        refspecs = extract_additional_refspecs((TEKTON / manifest_name).read_text(encoding="utf-8"))
        self.assertEqual(len(refspecs), 1)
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

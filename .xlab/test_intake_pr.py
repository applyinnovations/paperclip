"""Tests for intake_pr.py: python3 -m unittest discover -s .xlab -p 'test_*.py'"""

import io
import json
import pathlib
import sys
import tempfile
import unittest
import urllib.error
from contextlib import redirect_stdout
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import intake_pr  # noqa: E402


BRANCH, SHA = "intake/checkpoint-20261207", "a" * 40


class FakeGitHub:
    def __init__(self, existing=None):
        self.calls = []
        self.existing = existing or []

    def __call__(self, method, path, data=None, ok=()):
        self.calls.append((method, path, data))
        if method == "GET":
            return self.existing
        if path.endswith("/pulls"):
            return {"number": 7, "node_id": "PR_7", "html_url": "https://example/pull/7"}
        return {}


class ReadRequestTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = pathlib.Path(tmp.name)
        self.plan = self.dir / "plan"
        self.plan.mkdir()
        self.pushed = self.dir / "pushed-branch"
        self.write_plan()

    def write_plan(self, branch=BRANCH, sha=SHA, labels="upstream\n", body="body"):
        (self.plan / "branch").write_text(branch + "\n")
        (self.plan / "sha").write_text(sha + "\n")
        (self.plan / "labels").write_text(labels)
        (self.plan / "body.md").write_text(body)
        self.pushed.write_text(branch + "\n")

    def test_nothing_pushed_opens_nothing(self):
        self.pushed.unlink()
        self.assertIsNone(intake_pr.read_request(self.plan, self.pushed))

    def test_valid_plan_is_read_and_handoff_consumed(self):
        self.write_plan(branch=BRANCH + "-abcdef0", labels="upstream\nneeds-review: conflict\n")
        request = intake_pr.read_request(self.plan, self.pushed)
        self.assertEqual(request, {"branch": BRANCH + "-abcdef0", "sha": SHA, "body": "body",
                                   "labels": ["upstream", "needs-review: conflict"]})
        self.assertFalse(self.pushed.exists())

    def test_body_is_truncated(self):
        self.write_plan(body="x" * (intake_pr.BODY_LIMIT + 10))
        body = intake_pr.read_request(self.plan, self.pushed)["body"]
        self.assertTrue(body.startswith("x" * intake_pr.BODY_LIMIT))
        self.assertIn("truncated", body)
        self.assertLess(len(body), intake_pr.BODY_LIMIT + 200)

    def test_rejects_inconsistent_or_unexpected_plans(self):
        cases = {
            "branch mismatch": lambda: self.pushed.write_text("intake/checkpoint-20261208\n"),
            "bad pushed branch": lambda: self.pushed.write_text("xlab\n"),
            "bad sha": lambda: self.write_plan(sha="main"),
            "unknown label": lambda: self.write_plan(labels="upstream\nship-it\n"),
            "no upstream label": lambda: self.write_plan(labels="needs-review: conflict\n"),
        }
        for name, corrupt in cases.items():
            with self.subTest(name):
                self.write_plan()
                corrupt()
                with self.assertRaises(SystemExit) as raised:
                    intake_pr.read_request(self.plan, self.pushed)
                self.assertNotEqual(raised.exception.code, 0)


class PublishTest(unittest.TestCase):
    request = {"branch": BRANCH, "sha": SHA, "labels": ["upstream"], "body": "b"}

    def publish(self, github, **overrides):
        with redirect_stdout(io.StringIO()):
            intake_pr.publish({**self.request, **overrides}, github)

    def test_existing_pull_request_is_left_alone(self):
        github = FakeGitHub(existing=[{"number": 1}])
        self.publish(github)
        self.assertEqual(github.calls, [
            ("GET", f"/repos/applyinnovations/paperclip/pulls?head=applyinnovations:{BRANCH}&state=all", None)])

    def test_opens_and_labels_without_auto_merge(self):
        github = FakeGitHub()
        self.publish(github)
        pull = next(c for c in github.calls if c[1].endswith("/pulls"))
        self.assertEqual(pull[2]["head"], BRANCH)
        self.assertEqual(pull[2]["base"], "xlab")
        self.assertEqual(pull[2]["title"], f"Merge upstream checkpoint {SHA[:12]} into xlab")
        self.assertIn(("POST", "/repos/applyinnovations/paperclip/issues/7/labels", {"labels": ["upstream"]}),
                      github.calls)
        self.assertNotIn("/graphql", [c[1] for c in github.calls])


class GitHubClientTest(unittest.TestCase):
    def error(self, code):
        return urllib.error.HTTPError("u", code, "m", {}, io.BytesIO(b"detail"))

    def test_sends_token_and_json(self):
        response = mock.MagicMock()
        response.__enter__.return_value = io.BytesIO(b'{"ok": true}')
        with mock.patch("urllib.request.urlopen", return_value=response) as urlopen:
            self.assertEqual(intake_pr.GitHub("t0ken")("POST", "/x", {"a": 1}), {"ok": True})
        sent = urlopen.call_args[0][0]
        self.assertEqual(sent.get_header("Authorization"), "Bearer t0ken")
        self.assertEqual(json.loads(sent.data), {"a": 1})

    def test_allowed_error_returns_none_other_errors_fail(self):
        with mock.patch("urllib.request.urlopen", side_effect=self.error(422)):
            self.assertIsNone(intake_pr.GitHub("t")("POST", "/labels", {}, ok=(422,)))
        with mock.patch("urllib.request.urlopen", side_effect=self.error(403)):
            with self.assertRaises(SystemExit) as raised:
                intake_pr.GitHub("t")("POST", "/labels", {}, ok=(422,))
        self.assertIn("403", str(raised.exception.code))
        self.assertNotIn("Bearer", str(raised.exception.code))


if __name__ == "__main__":
    unittest.main()

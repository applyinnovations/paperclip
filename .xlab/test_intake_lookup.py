"""Tests for intake_lookup.py: python3 -m unittest discover -s .xlab -p 'test_*.py'"""

import email.message
import io
import json
import pathlib
import sys
import unittest
import urllib.error
from contextlib import redirect_stderr

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import intake_lookup  # noqa: E402

SHA = "a" * 40
NOW = 1_000_000


def http_error(url, code, **headers):
    message = email.message.Message()
    for name, value in headers.items():
        message[name.replace("_", "-")] = str(value)
    return urllib.error.HTTPError(url, code, "error", message, io.BytesIO(b"{}"))


class FakeAPI:
    """urlopen stand-in: answers by path, or raises queued errors first."""

    def __init__(self, routes, errors=()):
        self.routes, self.errors = routes, list(errors)
        self.requests, self.slept = [], []

    def __call__(self, request, timeout):
        self.requests.append(request)
        path = request.full_url.removeprefix("https://api.github.com")
        if self.errors:
            raise self.errors.pop(0)
        return io.BytesIO(json.dumps(self.routes[path]).encode())

    def github(self, token="t0ken"):
        return intake_lookup.GitHub(token, sleep=self.slept.append, now=lambda: NOW, urlopen=self)


def routes(checks=(("success", "build"),), pulls=0, tag="v2026.1201.0", commit=SHA, pages=None):
    up, fork = "/repos/paperclipai/paperclip", "/repos/applyinnovations/paperclip"
    result = {
        f"{up}/releases/latest": {"tag_name": tag},
        f"{up}/commits/{tag}": {"sha": commit},
        f"{fork}/pulls?head=applyinnovations:upstream/{tag}&state=all": [{}] * pulls,
    }
    pages = pages or [[{"conclusion": c, "status": "completed", "name": n} for c, n in checks]]
    for number, runs in enumerate(pages, 1):
        result[f"{up}/commits/{commit}/check-runs?filter=latest&per_page=100&page={number}"] = {"check_runs": runs}
    return result


class LookupTest(unittest.TestCase):
    def test_reads_release_commit_pulls_and_checks_with_token(self):
        api = FakeAPI(routes(checks=[("success", "build"), ("failure", "e2e")], pulls=1))
        self.assertEqual(intake_lookup.lookup(api.github()), {
            "tag": "v2026.1201.0", "commit": SHA, "pull_requests": 1,
            "checks": ["success\tbuild", "failure\te2e"]})
        self.assertTrue(all(r.get_header("Authorization") == "Bearer t0ken" for r in api.requests))

    def test_anonymous_without_token(self):
        api = FakeAPI(routes())
        intake_lookup.lookup(api.github(token=None))
        self.assertTrue(all(r.get_header("Authorization") is None for r in api.requests))

    def test_pending_check_reports_status(self):
        api = FakeAPI(routes(pages=[[{"conclusion": None, "status": "in_progress", "name": "e2e"}]]))
        self.assertEqual(intake_lookup.lookup(api.github())["checks"], ["in_progress\te2e"])

    def test_check_runs_paginate(self):
        full = [{"conclusion": "success", "name": f"c{i}"} for i in range(100)]
        api = FakeAPI(routes(pages=[full, [{"conclusion": "success", "name": "last"}]]))
        self.assertEqual(len(intake_lookup.lookup(api.github())["checks"]), 101)

    def test_rejects_unexpected_tag_or_commit(self):
        for bad in (routes(tag="nightly"), routes(commit="main")):
            with self.subTest(bad=bad), self.assertRaises(SystemExit):
                intake_lookup.lookup(FakeAPI(bad).github())


class RetryTest(unittest.TestCase):
    def get(self, *errors):
        api = FakeAPI({"/x": {"ok": True}}, errors)
        with redirect_stderr(io.StringIO()):
            result = api.github().get("/x")
        return result, api.slept

    def test_rate_limited_403_waits_for_reset(self):
        result, slept = self.get(http_error("/x", 403, x_ratelimit_remaining=0, x_ratelimit_reset=NOW + 120))
        self.assertEqual(result, {"ok": True})
        self.assertEqual(slept, [121])

    def test_secondary_limit_honours_retry_after(self):
        self.assertEqual(self.get(http_error("/x", 429, retry_after=30))[1], [30])

    def test_reset_beyond_the_run_fails_fast(self):
        with self.assertRaises(SystemExit) as raised:
            self.get(http_error("/x", 403, x_ratelimit_remaining=0, x_ratelimit_reset=NOW + 3600))
        self.assertIn("x-ratelimit-remaining: 0", str(raised.exception))

    def test_plain_403_is_not_retried(self):
        with self.assertRaises(SystemExit):
            self.get(http_error("/x", 403, x_ratelimit_remaining=4999))

    def test_server_errors_retry_then_give_up(self):
        self.assertEqual(self.get(http_error("/x", 502))[1], [2])
        with self.assertRaises(SystemExit):
            self.get(*[http_error("/x", 502) for _ in range(intake_lookup.ATTEMPTS)])

    def test_network_errors_retry(self):
        self.assertEqual(self.get(urllib.error.URLError("reset"))[1], [2])


if __name__ == "__main__":
    unittest.main()

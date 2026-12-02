"""Tests for intake_lookup.py: python3 -m unittest discover -s .xlab -p 'test_*.py'"""

import email.message
import io
import json
import pathlib
import sys
import tempfile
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


UP, FORK = "/repos/paperclipai/paperclip", "/repos/applyinnovations/paperclip"
GREEN = [("completed", "success", "build"), ("completed", "skipped", "docs")]


def ci_routes(sha, runs=GREEN, statuses=(), pages=None):
    pages = pages or [[{"status": s, "conclusion": c, "name": n} for s, c, n in runs]]
    result = {f"{UP}/commits/{sha}/status": {"state": "pending", "total_count": len(statuses),
                                             "statuses": [{"state": st, "context": cx} for st, cx in statuses]}}
    for number, page in enumerate(pages, 1):
        result[f"{UP}/commits/{sha}/check-runs?filter=latest&per_page=100&page={number}"] = {"check_runs": page}
    return result


def routes(commits, pulls=()):
    """commits: [(sha, runs)] newest first."""
    result = {
        f"{UP}/commits?sha=master&per_page={intake_lookup.MAX_COMMITS}": [{"sha": sha} for sha, _ in commits],
        f"{FORK}/pulls?state=all&base=xlab&sort=created&direction=desc&per_page=100": list(pulls),
    }
    for sha, runs in commits:
        result.update(ci_routes(sha, runs))
    return result


class CiSummaryTest(unittest.TestCase):
    def summary(self, runs=GREEN, statuses=(), pages=None):
        return intake_lookup.ci_summary(FakeAPI(ci_routes(SHA, runs, statuses, pages)).github(), SHA)

    def test_green_counts_outcomes(self):
        summary = self.summary()
        self.assertTrue(summary["green"])
        self.assertEqual(summary["checkRuns"], {"total": 2, "conclusions": {"skipped": 1, "success": 1}})
        self.assertEqual(summary["statuses"], {"total": 0, "states": {}})

    def test_not_green(self):
        cases = {
            "failure": ([("completed", "failure", "e2e"), *GREEN], (), "check runs: 1 failure"),
            "cancelled": ([("completed", "cancelled", "e2e"), *GREEN], (), "check runs: 1 cancelled"),
            "pending": ([("in_progress", None, "e2e"), *GREEN], (), "check runs: 1 in_progress"),
            "no runs": ([], (), "no check runs"),
            "only skipped": ([("completed", "skipped", "docs")], (), "no successful check run"),
            "failed status": (GREEN, [("failure", "ci/x")], "statuses: 1 failure"),
        }
        for name, (runs, statuses, reason) in cases.items():
            with self.subTest(name):
                summary = self.summary(runs, statuses)
                self.assertFalse(summary["green"])
                self.assertEqual(summary["reason"], reason)

    def test_successful_statuses_are_green(self):
        self.assertTrue(self.summary(statuses=[("success", "ci/x")])["green"])

    def test_check_runs_paginate(self):
        full = [{"status": "completed", "conclusion": "success", "name": f"c{i}"} for i in range(100)]
        last = [{"status": "completed", "conclusion": "success", "name": "last"}]
        self.assertEqual(self.summary(pages=[full, last])["checkRuns"]["total"], 101)


class LookupTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.pin_file = pathlib.Path(tmp.name) / "upstream-pin.txt"

    def lookup(self, api, upstream_ref=None):
        return intake_lookup.lookup(api.github(), upstream_ref, self.pin_file)

    def test_newest_green_master_commit_with_token(self):
        red = [("completed", "cancelled", "e2e"), *GREEN]
        pulls = [{"head": {"ref": "intake/checkpoint-20261207", "sha": SHA}, "state": "open", "number": 9},
                 {"head": {"ref": "fix/other", "sha": SHA}, "state": "open", "number": 8}]
        api = FakeAPI(routes([("c" * 40, red), ("b" * 40, GREEN), (SHA, GREEN)], pulls))
        result = self.lookup(api)
        self.assertEqual(result["green"]["sha"], "b" * 40)
        self.assertEqual(result["passed"], [{"sha": "c" * 40, "reason": "check runs: 1 cancelled"}])
        self.assertIsNone(result["pin"])
        self.assertEqual(result["pulls"], [{"branch": "intake/checkpoint-20261207", "sha": SHA,
                                            "state": "open", "number": 9}])
        self.assertTrue(all(r.get_header("Authorization") == "Bearer t0ken" for r in api.requests))
        self.assertFalse(any(f"/commits/{SHA}/" in r.full_url for r in api.requests))

    def test_anonymous_without_token(self):
        api = FakeAPI(routes([(SHA, GREEN)]))
        intake_lookup.lookup(api.github(token=None), None, self.pin_file)
        self.assertTrue(all(r.get_header("Authorization") is None for r in api.requests))

    def test_no_green_commit(self):
        result = self.lookup(FakeAPI(routes([(SHA, [])])))
        self.assertIsNone(result["green"])
        self.assertEqual(result["passed"], [{"sha": SHA, "reason": "no check runs"}])

    def test_upstream_ref_pin_wins_over_the_pin_file(self):
        pinned = "d" * 40
        self.pin_file.write_text(f"# expedited\n{'e' * 40}\n")
        api = FakeAPI({**routes([(SHA, GREEN)]), **ci_routes(pinned, [("completed", "failure", "e2e")])})
        pin = self.lookup(api, pinned)["pin"]
        self.assertEqual((pin["sha"], pin["source"], pin["green"]), (pinned, "UPSTREAM_REF", False))

    def test_pin_file_and_unset_placeholder(self):
        pinned = "e" * 40
        self.pin_file.write_text(f"# expedited: APP-1\n\n{pinned}  # the fix\n")
        api = FakeAPI({**routes([(SHA, GREEN)]), **ci_routes(pinned)})
        pin = self.lookup(api, "{{ UPSTREAM_REF }}")["pin"]
        self.assertEqual((pin["sha"], pin["source"], pin["green"]), (pinned, ".xlab/upstream-pin.txt", True))

    def test_rejects_a_pin_that_is_not_a_full_sha(self):
        for ref in ("main", "abc1234", "A" * 40):
            with self.subTest(ref), self.assertRaises(SystemExit):
                self.lookup(FakeAPI(routes([(SHA, GREEN)])), ref)

    def test_rejects_unexpected_commit(self):
        with self.assertRaises(SystemExit):
            self.lookup(FakeAPI(routes([("main", GREEN)])))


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

"""Offline checks for the opt-in interactive Claude Code status line."""

import json
import pathlib
import subprocess
import sys
import unittest


SCRIPT = pathlib.Path(__file__).with_name("claude_statusline.py")


class ClaudeStatusLineTest(unittest.TestCase):
    def render(self, data):
        raw = data if isinstance(data, bytes) else json.dumps(data).encode()
        result = subprocess.run(
            [sys.executable, "-I", "-S", SCRIPT],
            input=raw,
            capture_output=True,
            timeout=5,
            check=True,
        )
        self.assertEqual(result.stderr, b"")
        return result.stdout.decode().rstrip("\n")

    def test_only_subscription_windows_reach_stdout(self):
        data = {
            "session_id": "private",
            "transcript_path": "/private/path",
            "context_window": {"used_percentage": 95},
            "rate_limits": {
                "five_hour": {
                    "used_percentage": 23.5,
                    "resets_at": 4102444800,
                    "secret": "private",
                },
                "seven_day": {"used_percentage": 0, "resets_at": 4102531200},
                "spend_limit": {"used_percentage": 80, "used_usd": 500},
                "unknown": {"used_percentage": 100},
            },
        }
        self.assertEqual(
            self.render(data),
            "5h 23.5% used, resets 2100-01-01 00:00 UTC | 7d 0% used, resets 2100-01-02 00:00 UTC",
        )

    def test_windows_and_values_can_be_absent_independently(self):
        self.assertEqual(self.render({"rate_limits": {"seven_day": {"used_percentage": 100}}}), "7d 100% used")
        self.assertEqual(
            self.render({"rate_limits": {"five_hour": {"resets_at": 4102444800}}}),
            "5h resets 2100-01-01 00:00 UTC",
        )
        for payload in ({}, [], {"rate_limits": None}, {"rate_limits": {"seven_day": {}}}):
            self.assertEqual(self.render(payload), "")

    def test_rejects_context_percentages_bad_types_expired_windows_and_escape_codes(self):
        for percent in (True, "92%", "\x1b[2J", -1, 101, {}, None, float("nan"), float("inf")):
            with self.subTest(percent=percent):
                self.assertEqual(self.render({"rate_limits": {"five_hour": {"used_percentage": percent}}}), "")
        for reset in (1, -1, False, "private", 4102444800000):
            data = {"rate_limits": {"five_hour": {"used_percentage": 20, "resets_at": reset}}}
            self.assertEqual(self.render(data), "")
        self.assertEqual(self.render({"context_window": {"used_percentage": 83}}), "")

    def test_malformed_or_oversized_input_is_silent(self):
        for payload in (
            b"private",
            b"\xff",
            b"[" * 2048 + b"]" * 2048,
            b'{"rate_limits":{},"rate_limits":{"five_hour":{"used_percentage":17}}}',
            b'{"rate_limits":{"seven_day":{"used_percentage":7}},"ignored":"' + b"x" * 270000 + b'"}',
        ):
            self.assertEqual(self.render(payload), "")


if __name__ == "__main__":
    unittest.main()

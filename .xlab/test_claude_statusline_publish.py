"""Synthetic inputs only. No live credentials, network traffic or model turns."""

import io
import json
import os
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4


module = runpy.run_path(str(Path(__file__).with_name("claude_statusline_publish.py")))
ORIGIN = "https://paperclip.xlab.now"
NOW = 1800000000


class Publish(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / ".paperclip"
        self.root.mkdir(mode=0o700)
        self.binding = [str(uuid4()) for _ in range(3)]
        self.entry = {"apiBase": ORIGIN, "token": "fixture-only"}
        self.auth = self.root / "auth.json"
        self.write_profile()
        self.patch("pwd.getpwuid").return_value.pw_dir = tmp.name
        self.patch("time.time").return_value = NOW
        self.client = self.patch("http.client.HTTPSConnection")
        self.connection = self.client.return_value
        self.response = self.connection.getresponse.return_value
        self.response.status = 204
        self.windows = {"five_hour": {"used_percentage": 0, "resets_at": NOW + 1200},
                        "seven_day": {"used_percentage": 15.25}}

    def patch(self, name):
        mock = patch(name)
        self.addCleanup(mock.stop)
        return mock.start()

    def write_profile(self):
        self.auth.write_text(json.dumps({"version": 1, "credentials": {ORIGIN: self.entry}}))
        self.auth.chmod(0o600)

    def render(self, raw=None, env=None):
        with patch.dict(os.environ, env or {}, clear=True), patch("sys.argv", ["publish", *self.binding]), \
                patch("sys.stdin") as stdin, patch("sys.stdout", new_callable=io.StringIO) as stdout, \
                patch("sys.stderr", new_callable=io.StringIO) as stderr:
            stdin.buffer = io.BytesIO(raw if raw is not None else json.dumps({"rate_limits": self.windows}).encode())
            module["main"]()
        self.assertEqual(stderr.getvalue(), "")
        self.assertNotIn("fixture-only", stdout.getvalue())
        self.assertNotIn("private", stdout.getvalue())
        return stdout.getvalue()

    def test_minimal_body_fixed_origin_and_coalesced_redraws(self):
        data = {"session_id": "private", "email": "private", "transcript_path": "private",
                "rate_limits": {**self.windows, "model": "private",
                                "five_hour": {**self.windows["five_hour"], "other": "private"}}}
        self.assertIn("5h 0% used", self.render(json.dumps(data).encode(), {
            "PAPERCLIP_API_URL": "https://wrong.invalid", "PAPERCLIP_AUTH_STORE": "/wrong",
            "PAPERCLIP_API_KEY": "wrong", "HTTPS_PROXY": "https://wrong.invalid",
        }))
        self.render()
        self.client.assert_called_once_with("paperclip.xlab.now", timeout=1.5)
        company, connection, grant = self.binding
        self.connection.request.assert_called_once_with(
            "POST", f"/api/companies/{company}/ai-connections/{connection}/claude-status-line",
            body=json.dumps({"grantId": grant, "observedAt": NOW, **self.windows}),
            headers={"Content-Type": "application/json", "Authorization": "Bearer fixture-only"})
        cache = (self.root / "claude-statusline.cache").read_text()
        self.assertRegex(cache, r"^[a-f0-9]{64} 1800000000\n$")
        self.windows["five_hour"]["used_percentage"] = 1
        self.render()
        self.assertEqual(self.client.call_count, 2)

    def test_absent_or_malformed_signal_never_reads_auth(self):
        with patch("os.open") as open_file:
            for raw in (b"private", b"{}" * (256 * 1024), b'{"rate_limits":{},"rate_limits":{}}',
                        b'{"context_window":{"used_percentage":30}}',
                        b'{"rate_limits":{"five_hour":{"used_percentage":true}}}',
                        b'{"rate_limits":{"five_hour":{"used_percentage":5,"resets_at":2100000000}}}',
                        b'{"rate_limits":{"seven_day":{"resets_at":1800001000}}}'):
                self.render(raw)
            self.binding[1] = "../other-company"
            self.assertIn("report unavailable", self.render())
            open_file.assert_not_called()
        self.client.assert_not_called()

    def test_rejects_invalid_origin_permissions_links_and_tls_overrides(self):
        self.assertIn("unavailable", self.render(env={"SSLKEYLOGFILE": "/tmp/wrong"}))
        self.auth.chmod(0o644)
        self.assertIn("unavailable", self.render())
        self.entry["apiBase"] = "https://other.invalid"
        self.write_profile()
        self.assertIn("unavailable", self.render())
        self.entry["apiBase"] = ORIGIN
        self.write_profile()
        self.auth.rename(self.root / "elsewhere")
        self.auth.symlink_to("elsewhere")
        self.assertIn("unavailable", self.render())
        self.client.assert_not_called()

    def test_no_redirects_error_disclosure_or_failed_response_caching(self):
        self.response.status = 302
        self.assertIn("report unavailable", self.render())
        self.client.assert_called_once()
        self.connection.request.side_effect = TimeoutError("private")
        self.assertIn("report unavailable", self.render())
        self.assertEqual(self.connection.close.call_count, 2)

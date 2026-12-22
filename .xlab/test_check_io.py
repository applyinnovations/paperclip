"""The optional write measurement must run the same PR checks as test-affected."""
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]


class CheckIO(unittest.TestCase):
    def test_canary_is_manual_and_keeps_the_required_script(self):
        pilot = (ROOT / ".tekton/check-io.yaml").read_text()
        normal = (ROOT / ".tekton/pull-request.yaml").read_text()
        for trigger in ("on-event", "on-cel-expression", "on-path-change"):
            self.assertNotIn("pipelinesascode.tekton.dev/" + trigger, pilot)
        self.assertIn("on-comment: ^/check-io$", pilot)
        self.assertIn("hostUsers: false", pilot)
        self.assertIn("runtimeClassName: runc-no-host-devices", pilot)
        self.assertIn("automountServiceAccountToken: false", pilot)
        self.assertIn("value: nix-check-v1", pilot)
        self.assertIn("value: nix-v1", normal)
        self.assertNotIn("stepSpecs:", pilot)
        script = r"(?ms)^          - name: SCRIPT\n            value: \|-\n(.*?)^        workspaces:"
        self.assertEqual(re.search(script, pilot).group(1), re.search(script, normal).group(1))


if __name__ == "__main__":
    unittest.main()

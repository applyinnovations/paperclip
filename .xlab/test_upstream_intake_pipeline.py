"""Contract tests for .tekton/upstream-intake.yaml zero-PVC & isolation wiring."""

import pathlib
import re
import unittest

REPO = pathlib.Path(__file__).resolve().parent.parent
TEKTON = REPO / ".tekton"


class UpstreamIntakePipelineTest(unittest.TestCase):
    def test_zero_pvcs_across_all_tekton_manifests(self):
        manifests = sorted(TEKTON.glob("*.yaml"))
        self.assertTrue(manifests)
        for path in manifests:
            with self.subTest(manifest=path.name):
                text = path.read_text()
                self.assertNotIn("volumeClaimTemplate", text)
                self.assertNotIn("storageClassName:", text)

    def test_upstream_intake_step_isolation(self):
        text = (TEKTON / "upstream-intake.yaml").read_text()
        self.assertNotIn("nodeSelector:", text)
        steps_block = text[text.index("\n          steps:\n"):text.index("\n  workspaces:\n")]
        chunks = re.split(r"\n            - name: ", steps_block)[1:]
        by_step = {chunk.splitlines()[0]: chunk for chunk in chunks}
        self.assertEqual(
            list(by_step),
            ["clone-trusted", "clone-source", "lookup", "plan", "push", "pull-request"],
        )
        # plan runs with zero credentials and never mounts trusted.
        self.assertNotIn("workspaces:", by_step["plan"])
        self.assertNotIn("git-auth", by_step["plan"])
        self.assertNotIn("deploy-key", by_step["plan"])
        self.assertNotIn("name: trusted", by_step["plan"])
        # lookup and pull-request see only git-auth, never deploy-key.
        for name in ("clone-trusted", "clone-source", "lookup", "pull-request"):
            self.assertIn("- name: git-auth", by_step[name])
            self.assertNotIn("deploy-key", by_step[name])
        # push sees only deploy-key, never git-auth.
        self.assertIn("- name: deploy-key", by_step["push"])
        self.assertNotIn("git-auth", by_step["push"])
        # lookup, push, and pull-request mount trusted read-only.
        for name in ("lookup", "push", "pull-request"):
            self.assertIn("name: trusted, mountPath: /workspace/trusted, readOnly: true", by_step[name])


if __name__ == "__main__":
    unittest.main()

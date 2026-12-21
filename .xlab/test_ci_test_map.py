"""Tests for ci_test_map.py: python3 -m unittest discover -s .xlab -p 'test_*.py'"""

import pathlib
import subprocess
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import ci_test_map  # noqa: E402
from ci_test_map import MapError, glob_regex, parse, select  # noqa: E402

TRACKED = [
    "server/src/services/authorization.ts",
    "server/src/services/access.ts",
    "server/src/services/issues.ts",
    "server/src/__tests__/authorization-service.test.ts",
    "server/src/__tests__/agent-cross-tenant-authz-routes.test.ts",
    "server/src/__tests__/muse-control.test.ts",
    "server/src/__tests__/issues-service.test.ts",
    "server/src/services/native-runtime/authorization-scope.test.ts",
]
RULES = parse(
    "# comment\n"
    "\n"
    "server/src/services/authorization.ts server/src/services/access.ts -> "
    "server/src/**/*authoriz*.test.ts server/src/**/*authz*.test.ts  # trailing\n"
    "server/src/services/authorization.ts -> server/src/__tests__/muse-control.test.ts\n"
)


class GlobTest(unittest.TestCase):
    def test_star_stays_within_a_segment(self):
        self.assertTrue(glob_regex("server/*.ts").match("server/a.ts"))
        self.assertFalse(glob_regex("server/*.ts").match("server/src/a.ts"))

    def test_double_star_spans_zero_or_more_directories(self):
        pattern = glob_regex("server/**/*.test.ts")
        self.assertTrue(pattern.match("server/a.test.ts"))
        self.assertTrue(pattern.match("server/src/__tests__/a.test.ts"))
        self.assertFalse(pattern.match("ui/src/a.test.ts"))

    def test_dots_are_literal_and_the_match_is_whole(self):
        self.assertFalse(glob_regex("a.ts").match("abts"))
        self.assertFalse(glob_regex("a.ts").match("a.tsx"))


class SelectTest(unittest.TestCase):
    def test_changed_source_adds_its_tests_across_rules(self):
        tests, report = select(RULES, ["server/src/services/authorization.ts"], TRACKED)
        self.assertEqual(
            tests,
            [
                "server/src/__tests__/agent-cross-tenant-authz-routes.test.ts",
                "server/src/__tests__/authorization-service.test.ts",
                "server/src/__tests__/muse-control.test.ts",
                "server/src/services/native-runtime/authorization-scope.test.ts",
            ],
        )
        self.assertEqual(len(report), 2)
        self.assertIn("line 3: server/src/services/authorization.ts changed", report[0])

    def test_any_listed_source_fires_the_rule(self):
        tests, _ = select(RULES, ["server/src/services/access.ts"], TRACKED)
        self.assertNotIn("server/src/__tests__/muse-control.test.ts", tests)
        self.assertIn("server/src/__tests__/authorization-service.test.ts", tests)

    def test_unmapped_change_adds_nothing(self):
        self.assertEqual(select(RULES, ["server/src/services/issues.ts"], TRACKED), ([], []))

    def test_source_missing_from_tree_fails_even_when_unchanged(self):
        rules = parse("server/src/services/gone.ts -> server/src/**/*authz*.test.ts\n")
        with self.assertRaisesRegex(MapError, "line 1: source server/src/services/gone.ts"):
            select(rules, [], TRACKED)

    def test_glob_matching_no_test_file_fails(self):
        # A source file matches the glob but is not a test file.
        rules = parse("server/src/services/access.ts -> server/src/services/*.ts\n")
        with self.assertRaisesRegex(MapError, "matches no test file"):
            select(rules, [], TRACKED)

    def test_malformed_rule_fails(self):
        for text in ["server/src/a.ts server/src/a.test.ts\n", " -> a.test.ts\n", "a.ts -> \n"]:
            with self.assertRaises(MapError, msg=text):
                parse(text)


class CommittedMapTest(unittest.TestCase):
    """The map in the repository parses and matches the current tree."""

    @classmethod
    def setUpClass(cls):
        root = pathlib.Path(__file__).resolve().parent.parent
        try:
            tracked = subprocess.run(
                ["git", "-C", str(root), "ls-files"], check=True, capture_output=True, text=True
            ).stdout.splitlines()
        except (OSError, subprocess.CalledProcessError):
            raise unittest.SkipTest("not a git checkout")
        cls.rules = parse(ci_test_map.MAP.read_text())
        cls.tracked = tracked

    def test_committed_map_is_valid_and_selects_muse_control(self):
        tests, _ = select(self.rules, ["server/src/services/authorization.ts"], self.tracked)
        self.assertIn("server/src/__tests__/muse-control.test.ts", tests)
        self.assertIn("server/src/__tests__/authorization-service.test.ts", tests)

    def test_production_only_changes_exercise_existing_regressions(self):
        # Simulate one changed production file at a time. Editing a test or
        # another source in the same PR can otherwise mask a missing rule.
        services = "server/src/services/"
        native = services + "native-runtime/"
        suites = "server/src/__tests__/"
        recovery = suites + "live-recovery-work.test.ts"
        telemetry = suites + "missing-server-telemetry-emissions.test.ts"
        stage = {
            native + "native-execution-policy-review-stage.test.ts",
            native + "native-stage-reviewer-finish.test.ts",
        }
        legacy = suites + "ai-legacy-compatibility.test.ts"
        fingerprint = {services + "heartbeat/session-fingerprint-inputs.test.ts"}
        queue = {
            services + "heartbeat/queued-run-dispatch-order.test.ts",
            services + "heartbeat/queued-run-line.test.ts",
            services + "heartbeat/queue.test.ts",
            services + "execution-projection-agent-queue.test.ts",
        }
        cases = {
            "server/src/adapters/registry.ts": fingerprint,
            "packages/adapter-utils/src/paperclip-runner-permissions.ts": fingerprint,
            services + "heartbeat/session-fingerprint-inputs.ts": fingerprint,
            services + "heartbeat/queued-run-dispatch-order.ts": queue,
            services + "heartbeat/queued-run-line.ts": queue,
            services + "heartbeat/queue.ts": queue,
            services + "recovery/service.ts": {
                recovery,
                suites + "heartbeat-process-recovery-part-4.test.ts",
                suites + "heartbeat-native-restart-suspension.test.ts",
            },
            services + "agent-lifecycle.ts": {recovery},
            native + "native-run-finalizer.ts": {telemetry, *stage},
            native + "native-run-projection.ts": {telemetry},
            native + "native-completion-feedback.ts": stage,
            native + "execution-stage-approval.ts": stage,
            services + "issue-execution-policy.ts": stage,
            services + "local-ai-credentials.ts": {legacy},
            "packages/adapters/codex-local/src/server/quota.ts": {legacy},
            services + "ai-account-identity.ts": {
                suites + "antigravity-managed-subscription.test.ts",
                suites + "antigravity-plugin-task-credential-writeback.test.ts",
                native + "antigravity-credential-recovery.test.ts",
            },
        }
        for source, expected in cases.items():
            with self.subTest(source=source):
                self.assertIn(source, self.tracked)
                selected, _ = select(self.rules, [source], self.tracked)
                missing = sorted(expected.difference(selected))
                self.assertFalse(missing, f"Missing suites for {source}: {missing}")


if __name__ == "__main__":
    unittest.main()

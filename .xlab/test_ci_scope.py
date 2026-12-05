"""Tests for .xlab/ci_scope.py.

python3 -m unittest discover -s .xlab -p 'test_*.py'
"""

import json
import pathlib
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import ci_scope  # noqa: E402


class NonCodePathTest(unittest.TestCase):
    def test_docs_and_fork_meta_are_non_code(self):
        for path in (
            "README.md",
            "DESIGN.md",
            "AGENTS.md",
            "OWNERS",
            "LICENSE",
            "docs/guides/intro.md",
            "doc/OIDC.md",
            ".xlab/ci.sh",
            ".xlab/ci_scope.py",
            ".xlab/patches/some-fix.md",
            ".tekton/pull-request.yaml",
            ".github/workflows/pr-trusted.yml",
            "screenshots/demo.png",
        ):
            self.assertTrue(ci_scope.is_non_code_path(path), path)

    def test_code_and_toolchain_pins_are_not_non_code(self):
        for path in (
            ".xlab/flake.nix",
            ".xlab/flake.lock",
            "package.json",
            "pnpm-lock.yaml",
            "server/src/index.ts",
            "packages/shared/src/cliplab/PROVENANCE.md",
            "packages/paperclip-runner/README.md",
            "Dockerfile",
            "scripts/run-tsc.mjs",
        ):
            self.assertFalse(ci_scope.is_non_code_path(path), path)


class RealWorkspaceScopeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.packages = ci_scope.discover_workspaces(ci_scope.REPO_ROOT)

    def test_discovers_core_workspaces_and_excludes_sandbox_providers(self):
        for name in (
            "@paperclipai/server",
            "@paperclipai/ui",
            "paperclipai",
            "@paperclipai/db",
            "@paperclipai/shared",
            "@paperclipai/paperclip-runner",
            "@paperclipai/plugin-sdk",
        ):
            self.assertIn(name, self.packages)
        for info in self.packages.values():
            self.assertFalse(info["dir"].startswith("packages/plugins/sandbox-providers/"))
            self.assertNotEqual(
                info["dir"],
                "packages/plugins/examples/plugin-orchestration-smoke-example",
            )

    def test_docs_and_ci_only_pr_skips_heavy_steps(self):
        plan = ci_scope.plan_scope(
            [".tekton/pull-request.yaml", ".xlab/ci.sh", "docs/intro.md", "README.md"],
            self.packages,
        )
        self.assertEqual(plan["mode"], "skip")
        self.assertFalse(plan["run_install"])
        self.assertEqual(plan["typecheck_packages"], [])
        self.assertEqual(plan["build_packages"], [])
        self.assertFalse(plan["needs_runner_rust"])

    def test_install_path_change_runs_install_only(self):
        # The niks3 store restore and install scripts decide how CI installs;
        # changing one must exercise the install, but nothing else (APP-3537).
        for path in sorted(ci_scope.INSTALL_SCOPE_EXACT):
            self.assertFalse(ci_scope.is_non_code_path(path), path)
            plan = ci_scope.plan_scope([path, ".xlab/ci.sh", "docs/intro.md"], self.packages)
            self.assertEqual(plan["mode"], "scoped", path)
            self.assertTrue(plan["run_install"], path)
            self.assertIn(f"install path changed: {path}", plan["reason"])
            self.assertEqual(plan["affected_packages"], [], path)
            self.assertEqual(plan["typecheck_packages"], [], path)
            self.assertEqual(plan["build_packages"], [], path)
            self.assertEqual(plan["standalone_dirs"], [], path)
            self.assertFalse(plan["needs_plugin_sdk_deps"], path)
            self.assertFalse(plan["needs_runner_ts_deps"], path)
            self.assertFalse(plan["needs_runner_rust"], path)

    def test_announcement_assets_are_not_skipped(self):
        # ui/src/lib/announcement-preview.ts imports this asset with ?raw;
        # deleting or renaming it must still build the UI.
        asset = (
            "announcements/examples/animated/assets/"
            "78bafb6adbfd9da899cdbb5d934b4c0b9df5d419d6f0a5104a87a7b25dcc6bd8.html"
        )
        importer = (ci_scope.REPO_ROOT / "ui/src/lib/announcement-preview.ts").read_text(encoding="utf-8")
        self.assertIn(asset, importer)
        self.assertFalse(ci_scope.is_non_code_path(asset))
        for changed in (
            [asset],
            [asset, "announcements/examples/animated/assets/renamed.html"],
            ["announcements/current.json"],
        ):
            plan = ci_scope.plan_scope(changed, self.packages)
            self.assertNotEqual(plan["mode"], "skip", changed)
            self.assertTrue(plan["run_install"], changed)
            self.assertIn("@paperclipai/ui", plan["typecheck_packages"], changed)
            self.assertIn("@paperclipai/ui", plan["build_packages"], changed)

    def test_docs_only_pr_still_skips(self):
        plan = ci_scope.plan_scope(["doc/OIDC.md", "docs/guides/intro.md", "README.md"], self.packages)
        self.assertEqual(plan["mode"], "skip")

    def test_flake_pin_change_triggers_full_scope(self):
        plan = ci_scope.plan_scope([".xlab/flake.lock"], self.packages)
        self.assertEqual(plan["mode"], "full")
        self.assertTrue(plan["needs_runner_rust"])

    def test_server_change_scopes_to_server_and_cli_without_rust(self):
        plan = ci_scope.plan_scope(
            ["server/src/services/heartbeat.ts", "server/src/__tests__/heartbeat.test.ts", ".xlab/patches/hb.md"],
            self.packages,
            selected_tests=["server/src/__tests__/heartbeat.test.ts"],
        )
        self.assertEqual(plan["mode"], "scoped")
        self.assertEqual(plan["affected_packages"], ["@paperclipai/server", "paperclipai"])
        self.assertTrue(plan["needs_plugin_sdk_deps"])
        self.assertTrue(plan["needs_runner_ts_deps"])
        self.assertFalse(plan["needs_runner_rust"])

    def test_server_change_with_runner_binary_test_enables_rust(self):
        plan = ci_scope.plan_scope(
            ["server/src/__tests__/dot-runner.test.ts", "server/scripts/prepare-runner-vendor.test.mjs"],
            self.packages,
            selected_tests=["server/scripts/prepare-runner-vendor.test.mjs"],
        )
        self.assertEqual(plan["mode"], "scoped")
        self.assertTrue(plan["needs_runner_rust"])

    def test_ui_page_change_scopes_to_ui_only(self):
        plan = ci_scope.plan_scope(["ui/src/pages/Dashboard.tsx"], self.packages)
        self.assertEqual(plan["mode"], "scoped")
        self.assertEqual(plan["affected_packages"], ["@paperclipai/ui"])
        self.assertFalse(plan["needs_runner_rust"])
        self.assertFalse(plan["needs_runner_ts_deps"])

    def test_ui_shared_lib_change_also_checks_server_and_cli(self):
        plan = ci_scope.plan_scope(["ui/src/lib/issue-execution-policy.ts"], self.packages)
        self.assertEqual(plan["mode"], "scoped")
        self.assertEqual(
            plan["affected_packages"],
            ["@paperclipai/server", "@paperclipai/ui", "paperclipai"],
        )
        self.assertFalse(plan["needs_runner_rust"])

    def test_db_change_scopes_to_db_server_and_cli_without_rust_or_ui(self):
        plan = ci_scope.plan_scope(["packages/db/src/client.ts"], self.packages)
        self.assertEqual(plan["mode"], "scoped")
        self.assertEqual(
            plan["affected_packages"],
            ["@paperclipai/db", "@paperclipai/server", "paperclipai"],
        )
        self.assertFalse(plan["needs_runner_rust"])

    def test_shared_change_skips_unrelated_runner_rust(self):
        plan = ci_scope.plan_scope(["packages/shared/src/index.ts"], self.packages)
        self.assertEqual(plan["mode"], "scoped")
        self.assertIn("@paperclipai/shared", plan["affected_packages"])
        self.assertIn("@paperclipai/server", plan["affected_packages"])
        self.assertIn("@paperclipai/ui", plan["affected_packages"])
        self.assertNotIn("@paperclipai/paperclip-runner", plan["affected_packages"])
        self.assertFalse(plan["needs_runner_rust"])

    def test_runner_or_eval_kernel_change_enables_rust(self):
        for path in (
            "packages/paperclip-runner/src/index.ts",
            "packages/paperclip-runner/scripts/kimi-distribution/package.json",
            "packages/paperclip-eval-kernel/src/index.ts",
        ):
            plan = ci_scope.plan_scope([path], self.packages)
            self.assertEqual(plan["mode"], "scoped", path)
            self.assertIn("@paperclipai/paperclip-runner", plan["affected_packages"], path)
            self.assertIn("@paperclipai/server", plan["affected_packages"], path)
            self.assertNotIn("@paperclipai/ui", plan["affected_packages"], path)
            self.assertTrue(plan["needs_runner_rust"], path)
            self.assertEqual(plan["standalone_dirs"], [], path)

    def test_standalone_sandbox_provider_scopes_without_workspace_builds(self):
        plan = ci_scope.plan_scope(
            [
                "packages/plugins/sandbox-providers/kubernetes/src/index.ts",
                "packages/plugins/sandbox-providers/kubernetes/src/index.test.ts",
                ".xlab/patches/k8s.md",
            ],
            self.packages,
            selected_tests=["packages/plugins/sandbox-providers/kubernetes/src/index.test.ts"],
        )
        self.assertEqual(plan["mode"], "scoped")
        self.assertEqual(plan["affected_packages"], [])
        self.assertEqual(plan["standalone_dirs"], ["packages/plugins/sandbox-providers/kubernetes"])
        self.assertTrue(plan["needs_plugin_sdk_deps"])
        self.assertFalse(plan["needs_runner_rust"])

    def test_implicit_cli_reverse_edges(self):
        for path in (
            "packages/plugins/create-paperclip-plugin/src/index.ts",
            "packages/adapters/hermes-gateway/src/index.ts",
        ):
            plan = ci_scope.plan_scope([path], self.packages)
            self.assertEqual(plan["mode"], "scoped", path)
            self.assertIn("paperclipai", plan["affected_packages"], path)

    def test_lockfile_or_root_config_triggers_full_scope(self):
        for path in ("pnpm-lock.yaml", "package.json", "tsconfig.base.json", "scripts/run-tsc.mjs", "Dockerfile"):
            plan = ci_scope.plan_scope([path], self.packages)
            self.assertEqual(plan["mode"], "full", path)
            self.assertTrue(plan["needs_runner_rust"], path)

    def test_runner_e2e_test_only_avoids_full_build(self):
        plan = ci_scope.plan_scope(
            ["tests/runner-e2e/prepare-report-lock.test.ts"],
            self.packages,
            selected_tests=["tests/runner-e2e/prepare-report-lock.test.ts"],
        )
        self.assertEqual(plan["mode"], "scoped")
        self.assertTrue(plan["run_install"])
        self.assertEqual(plan["affected_packages"], [])
        self.assertFalse(plan["needs_runner_rust"])

    def test_server_fast_build_command_strips_prepare_runner_vendor(self):
        cmd = ci_scope.server_fast_build_command()
        self.assertIsNotNone(cmd)
        self.assertTrue(cmd.startswith("node scripts/verify-runner-vendor-dependencies.mjs"))
        self.assertNotIn("prepare:runner-vendor", cmd)

    def test_server_fast_build_command_falls_back_when_prefix_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            pkg = pathlib.Path(tmp) / "package.json"
            pkg.write_text(json.dumps({"scripts": {"build": "tsc"}}), encoding="utf-8")
            self.assertIsNone(ci_scope.server_fast_build_command(pkg))


if __name__ == "__main__":
    unittest.main()

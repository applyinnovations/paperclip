"""Tests for .xlab/ci_scope.py.

python3 -m unittest discover -s .xlab -p 'test_*.py'
"""

import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
import uuid

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import ci_scope  # noqa: E402
import ci_test_map  # noqa: E402
import dev_loop  # noqa: E402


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
            "docker/browser-sidecar/Dockerfile",
            "docker/browser-sidecar/bin/smoke.mjs",
            "docker/daytona-runner/Dockerfile",
            "skills/paperclip/references/api-reference.md",
            "skills/paperclip/SKILL.md",
            "skills/paperclip/scripts/submit-agent-commentary.mjs",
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
            "packages/skills-catalog/src/index.ts",
            "Dockerfile",
            ".dockerignore",
            "scripts/run-tsc.mjs",
            "scripts/ci/vitest-selection-graph.mjs",
            "scripts/__tests__/provision-worktree-self-heal.test.mjs",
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
        for path in (
            "pnpm-lock.yaml",
            "package.json",
            "tsconfig.base.json",
            "Dockerfile",
            ".dockerignore",
            "patches/acpx@0.22.0.patch",
            "scripts/typecheck-sandbox-providers/package.json",
            *sorted(ci_scope.FULL_SCOPE_SCRIPTS),
        ):
            plan = ci_scope.plan_scope([path], self.packages)
            self.assertEqual(plan["mode"], "full", path)
            self.assertTrue(plan["needs_runner_rust"], path)

    def test_docker_tree_skips_without_tests_and_scopes_with_tests(self):
        plan = ci_scope.plan_scope(
            [
                "docker/browser-sidecar/Dockerfile",
                "docker/browser-sidecar/README.md",
                "docker/browser-sidecar/bin/smoke.mjs",
            ],
            self.packages,
        )
        self.assertEqual(plan["mode"], "skip")
        self.assertFalse(plan["run_install"])
        self.assertEqual(plan["affected_packages"], [])
        self.assertFalse(plan["needs_runner_rust"])

        with_test = ci_scope.plan_scope(
            ["docker/daytona-runner/Dockerfile", "tests/runner-e2e/daytona-image.test.ts"],
            self.packages,
            selected_tests=["tests/runner-e2e/daytona-image.test.ts"],
        )
        self.assertEqual(with_test["mode"], "scoped")
        self.assertTrue(with_test["run_install"])
        self.assertEqual(with_test["affected_packages"], [])
        self.assertFalse(with_test["needs_runner_rust"])

    def test_skills_tree_skips_without_tests_and_scopes_when_paired_with_tests(self):
        plan = ci_scope.plan_scope(
            ["skills/paperclip/references/api-reference.md"],
            self.packages,
        )
        self.assertEqual(plan["mode"], "skip")
        self.assertFalse(plan["run_install"])
        self.assertEqual(plan["affected_packages"], [])
        self.assertFalse(plan["needs_runner_rust"])

        with_server_test = ci_scope.plan_scope(
            [
                "skills/paperclip/scripts/submit-agent-commentary.mjs",
                "server/src/__tests__/agent-commentary-helper.test.ts",
            ],
            self.packages,
            selected_tests=["server/src/__tests__/agent-commentary-helper.test.ts"],
        )
        self.assertEqual(with_server_test["mode"], "scoped")
        self.assertEqual(with_server_test["affected_packages"], ["@paperclipai/server", "paperclipai"])
        self.assertFalse(with_server_test["needs_runner_rust"])

        with_e2e_test = ci_scope.plan_scope(
            ["skills/paperclip/references/api-reference.md", "tests/runner-e2e/first-task.test.ts"],
            self.packages,
            selected_tests=["tests/runner-e2e/first-task.test.ts"],
        )
        self.assertEqual(with_e2e_test["mode"], "scoped")
        self.assertEqual(with_e2e_test["affected_packages"], [])
        self.assertFalse(with_e2e_test["needs_runner_rust"])

    def _select_via_committed_map(self, changed):
        tracked = subprocess.run(
            ["git", "-C", str(ci_scope.REPO_ROOT), "ls-files"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.splitlines()
        rules = ci_test_map.parse(ci_test_map.MAP.read_text(encoding="utf-8"))
        changed_tests = [p for p in changed if dev_loop.TEST_FILE_RE.search(p)]
        mapped, _ = ci_test_map.select(rules, changed, tracked)
        return sorted(set(changed_tests) | set(mapped))

    def test_skill_sources_check_both_runner_inventories_without_a_native_build(self):
        contract = ci_scope.REPO_ROOT / "packages/paperclip-runner/spec/capability/source-contract.json"
        suite = "packages/paperclip-runner/test/capability-contract.test.mjs"
        for path in json.loads(contract.read_text(encoding="utf-8"))["skillSources"]:
            with self.subTest(path=path):
                selected = self._select_via_committed_map([path])
                self.assertIn(suite, selected)
                plan = ci_scope.plan_scope([path], self.packages, selected_tests=selected)
                self.assertEqual(plan["mode"], "scoped")
                self.assertFalse(plan["needs_runner_rust"])
                self.assertEqual(plan["build_packages"], [])
                routed = dev_loop.route_tests(selected, ci_scope.REPO_ROOT)
                self.assertIn(suite, routed["root_node"])
                self.assertNotIn(suite, routed["runner_pkg"])

    def test_runner_api_receipts_require_native_binary_for_direct_and_mapped_changes(self):
        suite = "server/src/services/native-runtime/runner-api.integration.test.ts"
        for path in (
            suite,
            "server/src/__tests__/helpers/runner-api-server.ts",
            "server/src/services/native-runtime/paperclip-runner-tool-authority.ts",
            "packages/paperclip-runner/src/live/runnerd-codex-transport.ts",
            "packages/paperclip-runner/src/control-plane/durable-prp-control-plane.ts",
        ):
            with self.subTest(path=path):
                selected = self._select_via_committed_map([path])
                self.assertIn(suite, selected)
                plan = ci_scope.plan_scope([path], self.packages, selected_tests=selected)
                self.assertTrue(plan["needs_runner_rust"])

    def test_nightly_only_suites_module_and_manifest_each_trigger_full_and_select_tests(self):
        for path in (
            "scripts/ci/nightly-only-suites.mjs",
            "scripts/ci/nightly-only-suites.json",
        ):
            # Changing either input on its own must never skip: both are shared
            # run-vitest-stable inputs and also map to focused PR-exclusion tests.
            plan_no_tests = ci_scope.plan_scope([path], self.packages)
            self.assertEqual(plan_no_tests["mode"], "full", path)
            self.assertTrue(plan_no_tests["run_install"], path)
            self.assertTrue(plan_no_tests["needs_runner_rust"], path)

            selected = self._select_via_committed_map([path])
            self.assertEqual(
                selected,
                [
                    "scripts/__tests__/run-vitest-stable-pr-mode.test.mjs",
                    "scripts/check-test-budget.test.mjs",
                ],
                path,
            )
            routed = dev_loop.route_tests(selected, ci_scope.REPO_ROOT)
            self.assertEqual(routed["script_node"], selected, path)
            self.assertEqual(routed["server"], [], path)
            self.assertEqual(routed["workspace"], [], path)

    def test_standalone_scripts_skip_without_tests_and_select_mapped_node_tests(self):
        # An unmapped standalone script with no selected tests fast-skips.
        unmapped_selected = self._select_via_committed_map(["scripts/kill-dev.sh"])
        self.assertEqual(unmapped_selected, [])
        unmapped_plan = ci_scope.plan_scope(
            ["scripts/kill-dev.sh"],
            self.packages,
            selected_tests=unmapped_selected,
        )
        self.assertEqual(unmapped_plan["mode"], "skip")
        self.assertFalse(unmapped_plan["run_install"])
        self.assertEqual(unmapped_plan["affected_packages"], [])
        self.assertFalse(unmapped_plan["needs_runner_rust"])

        # Source-only changes to mapped scripts select and route their focused
        # node:test suites via .xlab/ci-test-map.txt with zero workspace builds
        # and no Rust.
        expected_by_source = {
            "scripts/ci/vitest-selection-graph.mjs": [
                "scripts/ci/test-selection-inputs.test.mjs",
                "scripts/ci/test-selection-regression.integration.test.mjs",
                "scripts/ci/test-selection.integration.test.mjs",
            ],
            "scripts/ci/select-tests.mjs": [
                "scripts/ci/test-selection.integration.test.mjs",
            ],
            "scripts/ci/selection-eligibility.mjs": [
                "scripts/ci/test-selection.integration.test.mjs",
            ],
            "scripts/ci/test-selection-plan.mjs": [
                "scripts/ci/test-selection-workflow.test.mjs",
                "scripts/ci/test-selection.integration.test.mjs",
            ],
            "scripts/ci/select-projects.mjs": [
                "scripts/ci/test-selection-projects.integration.test.mjs",
                "scripts/ci/test-selection.integration.test.mjs",
            ],
            "scripts/setup-paperclip-worktree.sh": [
                "scripts/__tests__/provision-worktree-self-heal.test.mjs",
            ],
        }
        for source, expected_tests in expected_by_source.items():
            selected = self._select_via_committed_map([source])
            self.assertEqual(selected, expected_tests, source)

            plan = ci_scope.plan_scope([source], self.packages, selected_tests=selected)
            self.assertEqual(plan["mode"], "scoped", source)
            self.assertTrue(plan["run_install"], source)
            self.assertEqual(plan["affected_packages"], [], source)
            self.assertEqual(plan["typecheck_packages"], [], source)
            self.assertEqual(plan["build_packages"], [], source)
            self.assertEqual(plan["standalone_dirs"], [], source)
            self.assertFalse(plan["needs_runner_rust"], source)

            routed = dev_loop.route_tests(selected, ci_scope.REPO_ROOT)
            self.assertEqual(routed["script_node"], expected_tests, source)
            self.assertEqual(routed["server"], [], source)
            self.assertEqual(routed["workspace"], [], source)
            self.assertEqual(routed["runner_pkg"], [], source)
            self.assertEqual(routed["runner_e2e"], [], source)
            self.assertEqual(routed["runner_e2e_node"], [], source)
            self.assertEqual(routed["standalone"], {}, source)

        # Worktree helper + scripts/__tests__ test changed together also runs
        # scoped with 0 workspace builds and no Rust.
        both_changed = [
            "scripts/__tests__/provision-worktree-self-heal.test.mjs",
            "scripts/setup-paperclip-worktree.sh",
        ]
        both_selected = self._select_via_committed_map(both_changed)
        self.assertEqual(both_selected, ["scripts/__tests__/provision-worktree-self-heal.test.mjs"])
        worktree_plan = ci_scope.plan_scope(
            both_changed,
            self.packages,
            selected_tests=both_selected,
        )
        self.assertEqual(worktree_plan["mode"], "scoped")
        self.assertTrue(worktree_plan["run_install"])
        self.assertEqual(worktree_plan["affected_packages"], [])
        self.assertEqual(worktree_plan["typecheck_packages"], [])
        self.assertEqual(worktree_plan["build_packages"], [])
        self.assertFalse(worktree_plan["needs_runner_rust"])

    def test_workspace_specific_scripts_scope_to_owning_workspace_only(self):
        for ui_script in (
            "scripts/storybook-catalog.mjs",
            "scripts/storybook-feature-index.mjs",
            "scripts/check-maps.mjs",
            "scripts/feature-map.mjs",
            "scripts/storybook-agent-avatar-assets.mjs",
            "scripts/storybook-button-usage.mjs",
            "scripts/generate-ui-package-json.mjs",
        ):
            plan = ci_scope.plan_scope([ui_script], self.packages)
            self.assertEqual(plan["mode"], "scoped", ui_script)
            self.assertEqual(plan["affected_packages"], ["@paperclipai/ui"], ui_script)
            self.assertFalse(plan["needs_runner_rust"], ui_script)

        cli_plan = ci_scope.plan_scope(["scripts/cli-bundled-npm-dependencies.mjs"], self.packages)
        self.assertEqual(cli_plan["mode"], "scoped")
        self.assertEqual(cli_plan["affected_packages"], ["paperclipai"])
        self.assertFalse(cli_plan["needs_runner_rust"])

    def test_explicit_script_lists_reference_existing_files(self):
        for path in sorted(ci_scope.FULL_SCOPE_SCRIPTS | set(ci_scope.SCRIPT_WORKSPACE_MAP)):
            self.assertTrue((ci_scope.REPO_ROOT / path).is_file(), f"missing script in ci_scope map: {path}")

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

    def test_server_fast_typecheck_command_strips_runner_and_plugin_sdk_prep(self):
        cmd = ci_scope.server_fast_typecheck_command()
        self.assertIsNotNone(cmd)
        self.assertEqual(cmd, "node scripts/typecheck-layers.mjs")
        self.assertNotIn("build:typescript", cmd)
        self.assertNotIn("ensure-build-deps", cmd)

    def test_server_fast_typecheck_command_falls_back_when_prefix_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            pkg = pathlib.Path(tmp) / "package.json"
            pkg.write_text(json.dumps({"scripts": {"typecheck": "tsc --noEmit"}}), encoding="utf-8")
            self.assertIsNone(ci_scope.server_fast_typecheck_command(pkg))


class XlabScriptsNeededTest(unittest.TestCase):
    """APP-8312: change-scoped PRs run the .xlab tests only when they can see the change."""

    def test_xlab_tekton_full_scope_and_manifests_trigger(self):
        for path in (
            ".xlab/ci.sh",
            ".xlab/test_ci_scope.py",
            ".xlab/flake.lock",
            ".tekton/pull-request.yaml",
            "pnpm-lock.yaml",
            "package.json",
            "patches/foo@1.0.0.patch",
            "scripts/run-tsc.mjs",
            "server/package.json",
            "ui/package.json",
            "packages/shared/package.json",
        ):
            with self.subTest(path=path):
                self.assertEqual(ci_scope.xlab_scripts_needed(["docs/a.md", path]), path)

    def test_paths_the_xlab_sources_name_trigger(self):
        # Read from the real checkout by test_ci_scope.py / ci_scope.py.
        for path in (
            "ui/src/lib/announcement-preview.ts",
            "packages/paperclip-runner/spec/capability/source-contract.json",
            "scripts/storybook-catalog.mjs",
        ):
            with self.subTest(path=path):
                self.assertEqual(ci_scope.xlab_scripts_needed([path]), path)

    def test_ordinary_code_and_docs_changes_skip(self):
        # Built at run time: a path written out in an .xlab source would count
        # as one the tests read.
        fresh = uuid.uuid4().hex
        self.assertIsNone(ci_scope.xlab_scripts_needed([]))
        self.assertIsNone(ci_scope.xlab_scripts_needed([
            f"server/src/services/{fresh}.ts",
            f"server/src/__tests__/{fresh}.test.ts",
            f"ui/src/components/{fresh}.tsx",
            f"doc/{fresh}.md",
            "README.md",
        ]))

    def test_most_tracked_files_skip(self):
        tracked = subprocess.run(
            ["git", "-C", str(ci_scope.REPO_ROOT), "ls-files"], check=True, capture_output=True, text=True,
        ).stdout.splitlines()
        outside = [p for p in tracked if not p.startswith(ci_scope.XLAB_SCRIPTS_PREFIXES)]
        triggered = [p for p in outside if ci_scope.xlab_scripts_needed([p])]
        self.assertLess(len(triggered) / len(outside), 0.05, triggered[:20])

    def test_cli_exit_codes(self):
        import gitfixture
        import xlab_test_git

        real_git = xlab_test_git.real_git()
        with tempfile.TemporaryDirectory() as tmp:
            repo = pathlib.Path(tmp) / "repo"
            bin_dir = pathlib.Path(tmp) / "bin"
            bin_dir.mkdir()
            os.symlink(real_git, bin_dir / "git")
            env = dict(gitfixture.git_env(os.environ), PATH=f"{bin_dir}{os.pathsep}{os.environ['PATH']}")
            doc = f"doc/{uuid.uuid4().hex}.md"

            def git(*args):
                subprocess.run([real_git, "-C", str(repo), *args], check=True, env=env, capture_output=True)

            repo.mkdir()
            git("init", "-q", "-b", "xlab")
            (repo / "doc").mkdir()
            (repo / doc).write_text("a\n")
            git("add", ".")
            git("commit", "-qm", "base")
            git("branch", "ci-base")

            def run():
                return subprocess.run(
                    [sys.executable, "-I", str(ci_scope.HERE / "ci_scope.py"), "xlab-scripts-needed", "ci-base"],
                    cwd=repo, env=env, capture_output=True, text=True,
                )

            (repo / doc).write_text("b\n")
            git("commit", "-qam", "docs")
            proc = run()
            self.assertEqual(proc.returncode, 1, proc.stderr)
            self.assertIn("xlab-scripts skipped", proc.stderr)
            (repo / ".tekton").mkdir()
            (repo / ".tekton/x.yaml").write_text("x\n")
            git("add", ".")
            git("commit", "-qm", "tekton")
            proc = run()
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn(".tekton/x.yaml changed", proc.stderr)


if __name__ == "__main__":
    unittest.main()

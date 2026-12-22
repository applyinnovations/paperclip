"""Tests for fork_guard.py against a tiny upstream and fork.

python3 -m unittest discover -s .xlab -p 'test_*.py'
"""

import json
import os
import pathlib
import subprocess
import sys
import unittest

HERE = pathlib.Path(__file__).resolve().parent
SCRIPT = HERE / "fork_guard.py"
sys.path.insert(0, str(HERE))
import fork_guard  # noqa: E402
from gitfixture import fixture_dir, git_env  # noqa: E402

ENV = git_env({**os.environ, "GIT_COMMITTER_DATE": "2024-01-01T23:30:00-0800"})
MIG = "packages/db/src/migrations"


def patch_file(title, branch="`fix/a` ([#1](https://example.invalid/1))", status="Not yet offered",
               why="Because.", disposition="keep-minimal"):
    """A patch record; disposition=None leaves out the Disposition line, as records from before it did."""
    line = f"- Disposition: {disposition}\n" if disposition is not None else ""
    return f"# {title}\n\n- Branch: {branch}\n- Upstream status: {status}\n{line}\n{why}\n"


def git(cwd, *args):
    return subprocess.run(["git", "-C", str(cwd), *args], env=ENV, check=True,
                          capture_output=True, text=True).stdout.strip()


class FindTermsTest(unittest.TestCase):
    patterns = fork_guard.compile_terms(["xlab", "playable", "apply innovations", "xlab.now"])

    def hits(self, text):
        return fork_guard.find_terms(self.patterns, text)

    def test_whole_words_any_case(self):
        self.assertEqual(self.hits('login: "paperclip-xlab-now[bot]"'), ["xlab"])
        self.assertEqual(self.hits("XLAB_GITHUB_APP=1"), ["xlab"])
        self.assertEqual(self.hits("https://id.xlab.now/realms"), ["xlab", "xlab.now"])
        self.assertEqual(self.hits("const PLAYABLE = 1"), ["playable"])
        self.assertEqual(self.hits("Apply  Innovations Pty"), ["apply innovations"])
        self.assertEqual(self.hits("apply-innovations"), ["apply innovations"])

    def test_camel_case_boundaries(self):
        self.assertEqual(self.hits("function XlabLogin() {}"), ["xlab"])
        self.assertEqual(self.hits("const isXlab = true"), ["xlab"])

    def test_inside_other_words(self):
        for text in ("InviteUxLab", "checkboxLabel", "xlabel", "XLABEL", "replayable",
                     "isDisplayable", "NON_REPLAYABLE_FIELDS", "apply innovationsy"):
            self.assertEqual(self.hits(text), [], text)

    def test_denylist_comments_and_blanks(self):
        self.assertEqual(fork_guard.parse_denylist("# c\n\nxlab  # ours\n apply innovations\n"),
                         ["xlab", "apply innovations"])


class MigratedPatchesTest(unittest.TestCase):
    def test_every_carried_patch_file_is_valid(self):
        files = sorted((HERE / "patches").glob("*"))
        self.assertTrue(files)
        for file in files:
            path = f".xlab/patches/{file.name}"
            text = file.read_text()
            problems = fork_guard.patch_file_problems(path, text)
            self.assertEqual(problems, [], path)


class ForkGuardTest(unittest.TestCase):
    def setUp(self):
        self.dir = fixture_dir(self)
        # Upstream: v1.0.0 has one migration; v1.1.0 adds a second and a line
        # that happens to contain a deny-list word; master then adds a third.
        self.up = self.dir / "upstream"
        git(self.dir, "init", "--quiet", "-b", "master", str(self.up))
        self.write(self.up, f"{MIG}/0001_init.sql", "create table a();\n")
        self.write(self.up, f"{MIG}/meta/_journal.json", '{"entries": [1]}\n')
        self.write(self.up, "src/app.ts", "export const a = 1;\n")
        self.write(self.up, "src/video.ts", "// render\n")
        self.commit(self.up, "v1.0.0")
        git(self.up, "tag", "v1.0.0")
        self.write(self.up, f"{MIG}/0002_more.sql", "create table b();\n")
        self.write(self.up, f"{MIG}/meta/_journal.json", '{"entries": [1, 2]}\n')
        self.write(self.up, "src/video.ts", "// render\n// a playable video\n")
        self.commit(self.up, "v1.1.0")
        git(self.up, "tag", "v1.1.0")
        self.write(self.up, f"{MIG}/0003_next.sql", "create table c();\n")
        self.commit(self.up, "unreleased")
        # Fork: xlab is v1.0.0 plus the fork's files and one carried patch
        # that still names the deployment (fixtures awaiting cleanup).
        self.fork = self.dir / "fork"
        git(self.dir, "clone", "--quiet", "--branch", "v1.0.0", str(self.up), str(self.fork))
        git(self.fork, "checkout", "--quiet", "-b", "xlab")
        self.write(self.fork, ".xlab/fork-guard-denylist.txt",
                   (HERE / "fork-guard-denylist.txt").read_text())
        self.write(self.fork, ".xlab/patches/existing.md", patch_file("Existing change", disposition=None))
        self.write(self.fork, ".xlab/README.md", "Runs on xlab.\n")
        self.write(self.fork, "OWNERS", "approvers:\n  - someone-applyinnovations\n")
        self.write(self.fork, "src/fixture.ts", 'export const bot = "paperclip-xlab-now[bot]";\n')
        self.commit(self.fork, "fork")
        git(self.fork, "checkout", "--quiet", "-b", "pr")

    def write(self, repo, path, text):
        file = repo / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)

    def record(self, slug, text=None):
        self.write(self.fork, f".xlab/patches/{slug}.md", text or patch_file(slug))

    def commit(self, repo, message):
        git(repo, "add", "-A")
        git(repo, "commit", "--quiet", "--allow-empty", "-m", message)

    def run_guard(self, *args):
        env = {**ENV, "FORK_GUARD_UPSTREAM_URL": f"file://{self.up}"}
        return subprocess.run([sys.executable, "-I", str(SCRIPT), *args], cwd=self.fork, env=env,
                              capture_output=True, text=True)

    def check(self):
        return self.run_guard("check", "xlab", "HEAD")

    def assertPasses(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def assertFails(self, result, rule, text):
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn(f"FAIL {rule}", result.stdout)
        self.assertIn(text, result.stdout)

    # Patch record

    def test_ci_only_change_passes(self):
        self.write(self.fork, ".xlab/ci.sh", "echo xlab\n")
        self.write(self.fork, "OWNERS", "approvers:\n  - other-applyinnovations\n")
        self.commit(self.fork, "ci")
        self.assertPasses(self.check())

    def test_clean_fork_and_recorded_patch_skip_upstream_fetch(self):
        self.write(self.fork, "src/app.ts", "export const a = 2;\n")
        self.record("a-is-2")
        self.commit(self.fork, "clean recorded patch")
        env = {**ENV, "FORK_GUARD_UPSTREAM_URL": f"file://{self.dir}/does-not-exist"}
        result = subprocess.run(
            [sys.executable, "-I", str(SCRIPT), "check", "xlab", "HEAD"],
            cwd=self.fork, env=env, capture_output=True, text=True,
        )
        self.assertPasses(result)
        self.assertIn("not needed", result.stdout)

    def test_patch_without_record_fails(self):
        self.write(self.fork, "src/app.ts", "export const a = 2;\n")
        self.commit(self.fork, "patch")
        self.assertFails(self.check(), "patch record", "src/app.ts")

    def test_patch_with_new_patch_file_passes(self):
        self.write(self.fork, "src/app.ts", "export const a = 2;\n")
        self.record("a-is-2")
        self.commit(self.fork, "patch")
        self.assertPasses(self.check())

    def test_patch_with_edited_patch_file_passes(self):
        self.write(self.fork, "src/app.ts", "export const a = 2;\n")
        self.record("existing", patch_file("Existing change", why="Now also sets a to 2."))
        self.commit(self.fork, "patch")
        self.assertPasses(self.check())

    def seed_patches(self, count):
        # existing.md is already on xlab.
        for i in range(1, count):
            self.record(f"seed-{i}")
        self.commit(self.fork, "seed")
        git(self.fork, "branch", "-f", "xlab", "HEAD")

    def reviewed(self, review="2024-03-31", disposition="keep-minimal"):
        return (patch_file("New", disposition=disposition) + f"- Review-by: {review}\n"
                "- Why-not-Layer-0: No plugin hook or existing patch covers dispatch.\n")

    def test_ceiling_and_growth_warning(self):
        self.seed_patches(184)
        self.record("last", self.reviewed())
        self.commit(self.fork, "at ceiling")
        result = self.check()
        self.assertPasses(result)
        self.assertIn("WARN", result.stdout)
        self.record("extra", self.reviewed())
        self.commit(self.fork, "over ceiling")
        result = self.check()
        self.assertFails(result, "patch record", "base_count=184")
        for word in ("head_count=186", "ceiling=185", "target=15", ".xlab/patches/<slug>.md", "drop-on-upstream"):
            self.assertIn(word, result.stdout)

    def test_replacement_and_reduction_above_ceiling(self):
        self.seed_patches(187)
        git(self.fork, "rm", "--quiet", ".xlab/patches/seed-1.md")
        self.record("replacement", self.reviewed())
        self.commit(self.fork, "replace")
        result = self.check()
        self.assertPasses(result)
        self.assertNotIn("WARN", result.stdout)
        git(self.fork, "rm", "--quiet", ".xlab/patches/seed-2.md")
        self.commit(self.fork, "reduce")
        self.assertPasses(self.check())

    def test_concurrent_deletions_do_not_block_edits_or_smaller_reductions(self):
        self.seed_patches(188)
        git(self.fork, "rm", "--quiet", ".xlab/patches/seed-1.md", ".xlab/patches/seed-2.md")
        self.commit(self.fork, "parallel reduction")
        git(self.fork, "branch", "-f", "xlab", "HEAD")
        git(self.fork, "checkout", "--quiet", "-B", "pr", "HEAD~1")
        self.record("existing")
        self.commit(self.fork, "our edit")
        result = self.check()
        self.assertPasses(result)
        self.assertNotIn("WARN", result.stdout)
        git(self.fork, "rm", "--quiet", ".xlab/patches/seed-3.md")
        self.commit(self.fork, "our reduction")
        result = self.check()
        self.assertPasses(result)
        self.assertNotIn("WARN", result.stdout)

    def test_concurrent_addition_does_not_mask_growth_above_ceiling(self):
        self.seed_patches(185)
        self.record("parallel", self.reviewed())
        self.commit(self.fork, "parallel addition")
        git(self.fork, "branch", "-f", "xlab", "HEAD")
        git(self.fork, "checkout", "--quiet", "-B", "pr", "HEAD~1")
        self.record("ours", self.reviewed())
        self.commit(self.fork, "our addition")
        result = self.check()
        self.assertFails(result, "patch record", "base_count=185, head_count=186")
        self.assertIn("WARN", result.stdout)

    def test_target_and_required_fields(self):
        self.seed_patches(14)
        self.record("last")
        self.commit(self.fork, "at target")
        result = self.check()
        self.assertPasses(result)
        self.assertNotIn("WARN", result.stdout)
        git(self.fork, "branch", "-f", "xlab", "HEAD")
        self.record("missing", patch_file("Example", why="```\n" + self.reviewed() + "```"))
        self.record("empty", self.reviewed().split("Layer-0:")[0] + "Layer-0:  \n")
        self.record("duplicate", self.reviewed() + "- Review-by: 2024-02-01\n- Why-not-Layer-0: More\n")
        self.commit(self.fork, "invalid metadata")
        result = self.check()
        self.assertFails(result, "patch record", "missing.md")
        for slug, field in (("missing", "Review-by"), ("missing", "Why-not-Layer-0"),
                            ("empty", "Why-not-Layer-0"), ("duplicate", "Review-by"),
                            ("duplicate", "Why-not-Layer-0")):
            self.assertRegex(result.stdout, rf"{slug}\.md: .*{field}")

    def test_review_windows_use_head_commit_date(self):
        self.seed_patches(15)
        drop = "`drop-on-upstream` — temporary"
        self.record("same-day", self.reviewed("2024-01-01"))
        self.record("thirty", self.reviewed("2024-01-31", drop))
        self.record("ninety", self.reviewed("2024-03-31"))
        self.commit(self.fork, "inclusive limits")
        self.assertPasses(self.check())
        self.record("past", self.reviewed("2023-12-31"))
        self.record("invalid", self.reviewed("2024-02-30"))
        self.record("compact", self.reviewed("20240102"))
        self.record("late-drop", self.reviewed("2024-02-01", drop))
        self.record("late", self.reviewed("2024-04-01"))
        self.commit(self.fork, "outside limits")
        result = self.check()
        self.assertFails(result, "patch record", "Review-by")
        for slug in ("past", "invalid", "compact", "late-drop", "late"):
            self.assertRegex(result.stdout, rf"{slug}\.md: .*Review-by")

    def test_edited_patch_only_checks_date_format(self):
        self.seed_patches(186)
        self.record("existing")
        self.commit(self.fork, "edit")
        self.assertPasses(self.check())
        self.record("existing", patch_file("Edit") + "- Review-by: 2020-01-01\n")
        self.commit(self.fork, "old date")
        self.assertPasses(self.check())
        self.record("existing", patch_file("Edit") + "- Review-by: 2024-13-01\n")
        self.commit(self.fork, "invalid date")
        self.assertFails(self.check(), "patch record", "Review-by")

    def test_intake_with_new_record_exempt_even_without_migration_or_name_hit(self):
        self.seed_patches(185)
        git(self.up, "checkout", "--quiet", "-b", "hotfix", "v1.0.0")
        self.write(self.up, "src/app.ts", "export const a = 2;\n")
        self.commit(self.up, "hotfix")
        git(self.up, "tag", "v1.0.1")
        git(self.fork, "fetch", "--quiet", str(self.up), "refs/tags/v1.0.1:refs/tags/v1.0.1")
        git(self.fork, "merge", "--quiet", "--no-edit", "v1.0.1")
        self.record("resolution")
        self.commit(self.fork, "record")
        result = self.check()
        self.assertPasses(result)
        self.assertIn("upstream intake", result.stdout)
        self.assertNotIn("WARN", result.stdout)

    def test_stats_at_revision(self):
        self.record("z", self.reviewed("2024-01-01", "drop-on-upstream"))
        self.record("a", self.reviewed("2024-02-01", "`drop-on-upstream` — temporary"))
        self.record("future", self.reviewed())
        self.commit(self.fork, "inventory")
        self.record("later")
        self.commit(self.fork, "later")
        args = ("stats", "HEAD~1", "--as-of", "2024-02-01")
        result = self.run_guard(*args, "--json")
        self.assertPasses(result)
        self.assertEqual(json.loads(result.stdout), {
            "rev": "HEAD~1", "carried_patches": 4, "ceiling": 185, "target": 15,
            "by_disposition": {"drop-on-upstream": 2, "upstream-pr": 0, "decouple-plugin": 0,
                               "keep-minimal": 1, "missing": 1},
            "drop_on_upstream_files": ["a", "z"], "missing_review_by_count": 1,
            "overdue_review_by": [{"slug": "z", "review_by": "2024-01-01"}],
        })
        result = self.run_guard(*args)
        self.assertPasses(result)
        for text in ("HEAD~1", "4 carried patches", "drop-on-upstream", "a, z", "z (2024-01-01)"):
            self.assertIn(text, result.stdout)
        self.assertEqual(self.run_guard("stats", "--as-of", "2024-02-31").returncode, 2)

    def test_deleted_patch_file_passes(self):
        # Upstream shipped it: ours goes, and so does its record.
        self.write(self.fork, "src/app.ts", "export const a = 2;\n")
        self.commit(self.fork, "carried")
        git(self.fork, "branch", "-f", "xlab", "HEAD")
        self.write(self.fork, "src/app.ts", "export const a = 1;\n")
        git(self.fork, "rm", "--quiet", ".xlab/patches/existing.md")
        self.commit(self.fork, "drop")
        self.assertPasses(self.check())

    def test_patch_file_outside_the_record_format_does_not_count(self):
        self.write(self.fork, "src/app.ts", "export const a = 2;\n")
        self.write(self.fork, ".xlab/patches/notes.txt", "a is 2\n")
        self.commit(self.fork, "patch")
        result = self.check()
        self.assertFails(result, "patch record", "without recording it")
        self.assertIn(".xlab/patches/notes.txt: not a patch file", result.stdout)

    def test_malformed_patch_files_fail(self):
        self.record("no-title", "- Branch: `fix/a`\n- Upstream status: Not yet offered\n")
        self.record("two-titles", patch_file("One") + "\n# Two\n")
        self.record("no-branch", "# T\n\n- Upstream status: Not yet offered\n")
        self.record("empty-status", "# T\n\n- Branch: `fix/a`\n- Upstream status:\n")
        self.record("Bad_Slug", patch_file("Bad slug"))
        self.commit(self.fork, "bad")
        result = self.check()
        self.assertFails(result, "patch record", ".xlab/patches/no-title.md: needs exactly one")
        self.assertIn(".xlab/patches/two-titles.md: needs exactly one non-empty '# ' title line, has 2",
                      result.stdout)
        self.assertIn(".xlab/patches/no-branch.md: needs a non-empty '- Branch:' line", result.stdout)
        self.assertIn(".xlab/patches/empty-status.md: needs a non-empty '- Upstream status:' line",
                      result.stdout)
        self.assertIn(".xlab/patches/Bad_Slug.md: not a patch file", result.stdout)

    def test_every_disposition_passes(self):
        self.write(self.fork, "src/app.ts", "export const a = 2;\n")
        for value in fork_guard.DISPOSITIONS:
            self.record(f"d-{value}", patch_file(value, disposition=value))
        self.record("d-backticks", patch_file("Backticks", disposition="`upstream-pr`"))
        self.record("d-rationale", patch_file("Rationale", disposition="`upstream-pr` — generic; offered upstream"))
        self.commit(self.fork, "patch")
        self.assertPasses(self.check())

    def test_missing_disposition_fails(self):
        self.write(self.fork, "src/app.ts", "export const a = 2;\n")
        self.record("a-is-2", patch_file("A is 2", disposition=None))
        self.commit(self.fork, "patch")
        self.assertFails(self.check(), "patch record",
                         ".xlab/patches/a-is-2.md: needs exactly one '- Disposition: <drop-on-upstream | upstream-pr"
                         " | decouple-plugin | keep-minimal>' line, has 0")

    def test_edited_record_without_disposition_fails(self):
        self.write(self.fork, "src/app.ts", "export const a = 2;\n")
        self.record("existing", patch_file("Existing change", why="Now also sets a to 2.", disposition=None))
        self.commit(self.fork, "patch")
        self.assertFails(self.check(), "patch record", ".xlab/patches/existing.md: needs exactly one '- Disposition:")

    def test_unknown_or_repeated_disposition_fails(self):
        self.write(self.fork, "src/app.ts", "export const a = 2;\n")
        self.record("unknown", patch_file("Unknown", disposition="keep"))
        self.record("prose", patch_file("Prose", disposition="we keep it minimal"))
        self.record("unbalanced", patch_file("Unbalanced", disposition="`keep-minimal"))
        self.record("twice", patch_file("Twice") + "- Disposition: upstream-pr\n")
        self.commit(self.fork, "patch")
        result = self.check()
        self.assertFails(result, "patch record",
                         ".xlab/patches/unknown.md: Disposition 'keep' is not one of drop-on-upstream, upstream-pr,"
                         " decouple-plugin, keep-minimal")
        self.assertIn(".xlab/patches/prose.md: Disposition 'we keep it minimal' is not one of", result.stdout)
        self.assertIn(".xlab/patches/unbalanced.md: Disposition '`keep-minimal' is not one of", result.stdout)
        self.assertIn(".xlab/patches/twice.md: needs exactly one '- Disposition:", result.stdout)

    def test_untouched_record_without_disposition_passes(self):
        # existing.md predates the Disposition line; a PR that does not touch it is not held to it.
        self.write(self.fork, "src/app.ts", "export const a = 2;\n")
        self.record("a-is-2")
        self.commit(self.fork, "patch")
        self.assertPasses(self.check())

    def test_deleted_record_without_disposition_passes(self):
        git(self.fork, "rm", "--quiet", ".xlab/patches/existing.md")
        self.commit(self.fork, "drop")
        self.assertPasses(self.check())

    def test_title_inside_a_code_fence_is_not_a_title(self):
        self.write(self.fork, "src/app.ts", "export const a = 2;\n")
        self.record("fenced", patch_file("Fenced", why="Run:\n\n```sh\n# a comment\nmake\n```\n"))
        self.commit(self.fork, "patch")
        self.assertPasses(self.check())

    def test_no_background_git(self):
        # Commits and the guard's fetch must not start detached maintenance.
        trace = self.dir / "trace2"
        trace.mkdir()
        self.write(self.fork, "src/app.ts", "export const a = 2;\n")
        env = {**ENV, "GIT_TRACE2_EVENT": str(trace)}
        for args in (["add", "-A"], ["commit", "--quiet", "-m", "change"]):
            subprocess.run(["git", "-C", str(self.fork), *args], env=env, check=True, capture_output=True)
        subprocess.run([sys.executable, "-I", str(SCRIPT), "check", "xlab", "HEAD"], cwd=self.fork,
                       env={**env, "FORK_GUARD_UPSTREAM_URL": f"file://{self.up}"}, capture_output=True)
        started = [json.loads(line).get("argv", []) for file in trace.iterdir()
                   for line in file.read_text().splitlines()]
        self.assertIn(["fetch"], [argv[1:2] for argv in started if "fetch" in argv])
        self.assertEqual([argv for argv in started if "maintenance" in argv or "gc" in argv], [])

    def test_readded_patches_ledger_fails(self):
        self.write(self.fork, "src/app.ts", "export const a = 2;\n")
        self.record("a-is-2")
        self.write(self.fork, ".xlab/PATCHES.md", "| Change |\n| a is 2 |\n")
        self.commit(self.fork, "stale resolution")
        self.assertFails(self.check(), "patch record", ".xlab/PATCHES.md: the shared ledger is retired")

    def test_parallel_patch_files_merge_cleanly(self):
        base = git(self.fork, "rev-parse", "HEAD")
        self.record("one")
        self.commit(self.fork, "one")
        one = git(self.fork, "rev-parse", "HEAD")
        git(self.fork, "checkout", "--quiet", "-b", "other", base)
        self.record("two")
        self.commit(self.fork, "two")
        result = subprocess.run(["git", "-C", str(self.fork), "merge-tree", "--write-tree", one, "HEAD"],
                                env=ENV, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    # Migrations

    def test_fork_authored_migration_fails(self):
        self.write(self.fork, f"{MIG}/0002_ours.sql", "create table ours();\n")
        self.write(self.fork, f"{MIG}/meta/_journal.json", '{"entries": [1, "ours"]}\n')
        self.record("ours")
        self.commit(self.fork, "migration")
        result = self.check()
        self.assertFails(result, "migrations", f"{MIG}/0002_ours.sql")
        self.assertIn(f"{MIG}/meta/_journal.json", result.stdout)

    def test_editing_an_upstream_migration_fails(self):
        self.write(self.fork, f"{MIG}/0001_init.sql", "create table a(x int);\n")
        self.record("edit")
        self.commit(self.fork, "edit")
        self.assertFails(self.check(), "migrations", f"{MIG}/0001_init.sql")

    def test_deleting_an_upstream_migration_fails(self):
        git(self.fork, "rm", "--quiet", f"{MIG}/0001_init.sql")
        self.record("drop")
        self.commit(self.fork, "drop")
        self.assertFails(self.check(), "migrations", "deletes")

    def test_unreleased_upstream_migration_copied_in_fails(self):
        # Byte-identical to upstream master, but no release HEAD contains has it.
        self.write(self.fork, f"{MIG}/0003_next.sql", "create table c();\n")
        self.record("early")
        self.commit(self.fork, "early")
        self.assertFails(self.check(), "migrations", "differs from upstream v1.0.0")

    # Upstream intake

    def test_intake_merge_of_a_release_passes(self):
        git(self.fork, "merge", "--quiet", "--no-edit", "v1.1.0")
        result = self.check()
        self.assertPasses(result)
        self.assertIn("upstream intake of v1.1.0; no patch record is required", result.stdout)

    def test_bare_release_branch_as_intake_passes(self):
        # Like the intake's upstream/<tag> PR head: the release itself.
        git(self.fork, "checkout", "--quiet", "-B", "pr", "v1.1.0")
        self.assertPasses(self.check())

    def test_intake_resolution_that_changes_a_migration_fails(self):
        git(self.fork, "merge", "--quiet", "--no-commit", "v1.1.0")
        self.write(self.fork, f"{MIG}/0002_more.sql", "create table b(x int);\n")
        self.commit(self.fork, "merge v1.1.0")
        self.assertFails(self.check(), "migrations", f"{MIG}/0002_more.sql")

    def test_intake_resolution_that_adds_a_deployment_name_fails(self):
        git(self.fork, "merge", "--quiet", "--no-commit", "v1.1.0")
        self.write(self.fork, "src/video.ts", "// render\n// a playable video\n// for xlab\n")
        self.commit(self.fork, "merge v1.1.0")
        self.assertFails(self.check(), "deployment names", "src/video.ts:3: adds xlab")

    # Upstream checkpoint intake (green master, not yet released)

    def unreleased(self):
        return git(self.up, "rev-parse", "master")

    def test_checkpoint_merge_with_unreleased_migration_passes(self):
        # A weekly checkpoint: upstream master past its newest release,
        # bringing 0002 (released) and 0003 (not released yet).
        git(self.fork, "merge", "--quiet", "--no-edit", self.unreleased())
        result = self.check()
        self.assertPasses(result)
        name = f"master@{self.unreleased()[:12]}"
        self.assertIn(f"upstream intake of {name}; no patch record is required", result.stdout)

    def test_checkpoint_with_feature_and_patch_record_fails(self):
        git(self.fork, "merge", "--quiet", "--no-edit", self.unreleased())
        self.write(self.fork, "src/feature.ts", "export const feature = 1;")
        self.record("feature")
        self.commit(self.fork, "feat(APP-999): add independent functionality")
        self.assertFails(self.check(), "intake scope", "land features separately")

    def test_checkpoint_only_requires_explanation_for_local_product_changes(self):
        git(self.fork, "merge", "--quiet", "--no-edit", self.unreleased())
        self.write(self.fork, ".xlab/upstream-checkpoint.json", "{}")
        self.commit(self.fork, "record checkpoint")
        self.assertPasses(self.check())
        self.write(self.fork, "src/app.ts", "export const a = 2;")
        self.commit(self.fork, "fix: adapt interface")
        self.assertFails(self.check(), "intake scope", "Intake-Compatibility:")
        git(self.fork, "commit", "--amend", "--quiet", "-m", "fix: adapt interface",
            "-m", "Intake-Compatibility: upstream no longer supports the previous interface")
        self.assertPasses(self.check())

    def test_feature_already_on_target_is_not_a_folded_feature(self):
        git(self.fork, "switch", "-q", "xlab")
        self.write(self.fork, "src/current.ts", "export const current = 1;")
        self.commit(self.fork, "feat: previously integrated")
        git(self.fork, "switch", "-q", "pr")
        git(self.fork, "merge", "-q", "--ff-only", "xlab")
        git(self.fork, "merge", "-q", "--no-edit", self.unreleased())
        self.assertPasses(self.check())

    def test_bare_checkpoint_branch_as_intake_passes(self):
        # Like the intake's intake/checkpoint-YYYYMMDD PR head: the commit itself.
        git(self.fork, "checkout", "--quiet", "-B", "pr", self.unreleased())
        self.assertPasses(self.check())

    def test_checkpoint_resolution_that_changes_an_unreleased_migration_fails(self):
        git(self.fork, "merge", "--quiet", "--no-commit", self.unreleased())
        self.write(self.fork, f"{MIG}/0003_next.sql", "create table c(x int);\n")
        self.commit(self.fork, "merge checkpoint")
        self.assertFails(self.check(), "migrations",
                         f"{MIG}/0003_next.sql: adds or edits a migration that differs from upstream master@")

    def test_fork_migration_after_a_checkpoint_fails(self):
        # Once xlab is on a checkpoint, our own PRs still cannot author one.
        git(self.fork, "checkout", "--quiet", "xlab")
        git(self.fork, "merge", "--quiet", "--no-edit", self.unreleased())
        git(self.fork, "checkout", "--quiet", "-B", "pr")
        self.write(self.fork, f"{MIG}/0004_ours.sql", "create table ours();\n")
        self.record("ours")
        self.commit(self.fork, "migration")
        result = self.check()
        self.assertFails(result, "migrations", f"{MIG}/0004_ours.sql")
        self.assertNotIn("upstream intake", result.stdout)

    def test_release_off_master_stays_the_reference_until_a_newer_checkpoint(self):
        # Upstream cuts releases on a branch off master: xlab on that release
        # contains an older master commit, which must not replace it.
        released = git(self.up, "rev-parse", "v1.0.0")
        git(self.up, "checkout", "--quiet", "-b", "release", released)
        self.write(self.up, f"{MIG}/0002_hotfix.sql", "create table h();\n")
        self.commit(self.up, "v1.0.1")
        git(self.up, "tag", "v1.0.1")
        git(self.up, "checkout", "--quiet", "master")
        git(self.fork, "fetch", "--quiet", str(self.up), "refs/tags/v1.0.1:refs/tags/v1.0.1")
        git(self.fork, "merge", "--quiet", "--no-edit", "v1.0.1")
        result = self.check()
        self.assertPasses(result)
        self.assertIn("upstream intake of v1.0.1", result.stdout)

    def test_without_upstream_master_falls_back_to_the_release(self):
        git(self.fork, "merge", "--quiet", "--no-edit", self.unreleased())
        self.run_guard("report")  # fetches the upstream refs
        git(self.fork, "update-ref", "-d", fork_guard.MASTER_REF)
        env_result = subprocess.run(
            [sys.executable, "-I", str(SCRIPT), "check", "xlab", "HEAD"], cwd=self.fork,
            env={**ENV, "FORK_GUARD_NO_FETCH": "1"}, capture_output=True, text=True)
        self.assertFails(env_result, "migrations", f"{MIG}/0003_next.sql: adds or edits a migration that"
                                                   f" differs from upstream v1.1.0")

    # Deployment names

    def test_added_deployment_name_fails(self):
        self.write(self.fork, "src/app.ts", 'export const a = 1;\nexport const host = "id.XLAB.now";\n')
        self.record("host")
        self.commit(self.fork, "host")
        self.assertFails(self.check(), "deployment names", "src/app.ts:2: adds xlab, xlab.now")

    def test_added_line_that_looks_like_a_diff_header_is_checked(self):
        self.write(self.fork, "src/app.ts", "-- a\n")
        self.commit(self.fork, "dashes")
        self.write(self.fork, "src/app.ts", "++ b/xlab\n")
        self.record("pluses")
        self.commit(self.fork, "pluses")
        self.assertFails(self.check(), "deployment names", "src/app.ts:1: adds xlab")

    def test_words_that_only_contain_a_term_pass(self):
        self.write(self.fork, "src/app.ts", "export const checkboxLabel = 'replayable UxLab';\n")
        self.record("label")
        self.commit(self.fork, "label")
        self.assertPasses(self.check())

    def test_existing_names_are_not_blocking(self):
        self.write(self.fork, "src/fixture.ts", 'export const bot = "paperclip-xlab-now[bot]";\nexport const n = 1;\n')
        self.record("n")
        self.commit(self.fork, "n")
        self.assertPasses(self.check())

    def test_deployment_file_name_fails(self):
        self.write(self.fork, "src/calile-apps.ts", "export {};\n")
        self.record("apps")
        self.commit(self.fork, "apps")
        self.assertFails(self.check(), "deployment names", "src/calile-apps.ts: file name contains calile")

    def test_denylist_comes_from_the_target_branch(self):
        self.write(self.fork, ".xlab/fork-guard-denylist.txt", "calile\n")
        self.write(self.fork, "src/app.ts", 'export const realm = "xlab";\n')
        self.record("realm")
        self.commit(self.fork, "loosen")
        self.assertFails(self.check(), "deployment names", "src/app.ts:1: adds xlab")

    # Report

    def test_report_lists_fork_names_and_never_fails(self):
        git(self.fork, "merge", "--quiet", "--no-edit", "v1.1.0")
        result = self.run_guard("report")
        self.assertPasses(result)
        self.assertIn("src/fixture.ts:1: xlab", result.stdout)
        self.assertNotIn("src/video.ts", result.stdout)
        self.assertNotIn("OWNERS:", result.stdout)
        self.assertNotIn(".xlab/README.md", result.stdout)
        self.assertIn("1 lines in 1 files", result.stdout)

    # Patches table

    def test_patches_renders_the_tree(self):
        self.record("pipes", patch_file("Choice `a | b`", branch="`feat/pipes`", status="Fork-only",
                                        why="First line\nsecond line.\n\nSecond paragraph.",
                                        disposition="`upstream-pr` — offered"))
        self.write(self.fork, ".xlab/patches/broken.md", "no title at all\n")
        self.commit(self.fork, "patches")
        git(self.fork, "merge", "--quiet", "--no-edit", "v1.1.0")
        result = self.run_guard("patches")
        self.assertPasses(result)
        self.assertIn("Base: upstream [`v1.1.0`]", result.stdout)
        self.assertIn("| Change | Branch | Why we carry it | Upstream status | Disposition |", result.stdout)
        self.assertIn("| Existing change | `fix/a` ([#1](https://example.invalid/1)) | Because. | Not yet offered |  |",
                      result.stdout)
        self.assertIn("| Choice `a \\| b` | `feat/pipes` | First line second line. Second paragraph. | Fork-only"
                      " | `upstream-pr` — offered |", result.stdout)
        self.assertIn("| broken.md |  | no title at all |  |  |", result.stdout)
        self.assertIn("3 carried patches", result.stdout)

    def test_usage_error(self):
        self.assertEqual(self.run_guard("bogus").returncode, 2)


if __name__ == "__main__":
    unittest.main()

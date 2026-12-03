"""Tests for fork_guard.py against a tiny upstream and fork.

python3 -m unittest discover -s .xlab -p 'test_*.py'
"""

import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
SCRIPT = HERE / "fork_guard.py"
sys.path.insert(0, str(HERE))
import fork_guard  # noqa: E402

ENV = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
       "GIT_COMMITTER_EMAIL": "t@t", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull}
# commit and fetch otherwise start `git maintenance run --auto --detach`, a
# background git that can outlive the test and race the fixture's cleanup.
# Appended to any GIT_CONFIG_COUNT entries the caller already passes.
_NO_BACKGROUND = {"maintenance.auto": "false", "gc.auto": "0", "gc.autoDetach": "false"}
_count = int(ENV.get("GIT_CONFIG_COUNT") or 0)
for _i, (_key, _value) in enumerate(_NO_BACKGROUND.items(), _count):
    ENV[f"GIT_CONFIG_KEY_{_i}"], ENV[f"GIT_CONFIG_VALUE_{_i}"] = _key, _value
ENV["GIT_CONFIG_COUNT"] = str(_count + len(_NO_BACKGROUND))
MIG = "packages/db/src/migrations"


def patch_file(title, branch="`fix/a` ([#1](https://example.invalid/1))", status="Not yet offered",
               why="Because."):
    return f"# {title}\n\n- Branch: {branch}\n- Upstream status: {status}\n\n{why}\n"


def processes_in(root):
    """(pid, command) of live processes whose cwd or command line is under root.

    Linux only (reads /proc); elsewhere returns nothing.
    """
    root = os.path.realpath(root)
    found = []
    for pid in os.listdir("/proc") if os.path.isdir("/proc") else []:
        if not pid.isdigit() or int(pid) == os.getpid():
            continue
        try:
            cwd = os.readlink(f"/proc/{pid}/cwd")
            with open(f"/proc/{pid}/cmdline", "rb") as f:
                cmd = f.read().replace(b"\0", b" ").decode(errors="replace").strip()
        except OSError:  # gone, or not ours to read
            continue
        if cwd == root or cwd.startswith(root + os.sep) or root in cmd:
            found.append((int(pid), cmd))
    return found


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
            self.assertEqual(fork_guard.patch_file_problems(path, file.read_text()), [], path)


class ForkGuardTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = pathlib.Path(tmp.name)
        # Runs before the cleanup: a git still running in the fixture would
        # race the delete, so name it instead of failing on "not empty".
        self.addCleanup(lambda: self.assertEqual(processes_in(self.dir), [], "still running in the fixture"))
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
        self.write(self.fork, ".xlab/patches/existing.md", patch_file("Existing change"))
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
                                        why="First line\nsecond line.\n\nSecond paragraph."))
        self.write(self.fork, ".xlab/patches/broken.md", "no title at all\n")
        self.commit(self.fork, "patches")
        git(self.fork, "merge", "--quiet", "--no-edit", "v1.1.0")
        result = self.run_guard("patches")
        self.assertPasses(result)
        self.assertIn("Base: upstream [`v1.1.0`]", result.stdout)
        self.assertIn("| Change | Branch | Why we carry it | Upstream status |", result.stdout)
        self.assertIn("| Existing change | `fix/a` ([#1](https://example.invalid/1)) | Because. | Not yet offered |",
                      result.stdout)
        self.assertIn("| Choice `a \\| b` | `feat/pipes` | First line second line. Second paragraph. | Fork-only |",
                      result.stdout)
        self.assertIn("| broken.md |  | no title at all |  |", result.stdout)
        self.assertIn("3 carried patches", result.stdout)

    def test_usage_error(self):
        self.assertEqual(self.run_guard("bogus").returncode, 2)


if __name__ == "__main__":
    unittest.main()

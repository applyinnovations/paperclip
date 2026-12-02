"""Tests for intake_plan.py against a tiny upstream and fork.

python3 -m unittest discover -s .xlab -p 'test_*.py'
"""

import datetime
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import intake_plan  # noqa: E402

ENV = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
       "GIT_COMMITTER_EMAIL": "t@t", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull}
MIG = "packages/db/src/migrations"
# Monday 2026-12-07 01:00 in Brisbane.
NOW = datetime.datetime(2026, 12, 6, 15, 0, tzinfo=datetime.timezone.utc)
CI = {"checkRuns": {"total": 2, "conclusions": {"skipped": 1, "success": 1}},
      "statuses": {"total": 0, "states": {}}}


def git(cwd, *args):
    return subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True,
                          text=True).stdout.strip()


def ci(sha, green=True, **extra):
    return {"sha": sha, "green": green, "reason": None if green else "check runs: 1 failure", **CI, **extra}


class PlanTest(unittest.TestCase):
    def setUp(self):
        saved = {k: os.environ.get(k) for k in ENV}
        os.environ.update(ENV)
        self.addCleanup(lambda: [os.environ.pop(k) if v is None else os.environ.__setitem__(k, v)
                                 for k, v in saved.items()])
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = pathlib.Path(tmp.name)
        # Upstream master: base, then a checkpoint bringing a migration and
        # touching app.ts and ui.ts, then a newer commit.
        self.up = self.dir / "upstream"
        git(self.dir, "init", "--quiet", "-b", "master", str(self.up))
        self.write(self.up, f"{MIG}/0001_init.sql", "create table a();\n")
        self.write(self.up, "src/app.ts", "export const a = 1;\n")
        self.write(self.up, "src/ui.ts", "export const ui = 1;\n")
        self.base = self.commit(self.up, "base")
        self.write(self.up, f"{MIG}/0002_more.sql", "create table b();\n")
        self.write(self.up, "src/app.ts", "export const a = 'upstream';\n")
        self.write(self.up, "src/ui.ts", "export const ui = 2;\n")
        self.green = self.commit(self.up, "feat: more (#2)")
        self.newer = self.commit(self.up, "chore: newer (#3)")
        # Fork: xlab carries a patch to app.ts with its record (one PR), a
        # CI-only change, and is checked out with the fork's remote names.
        self.fork = self.dir / "fork"
        git(self.dir, "clone", "--quiet", str(self.up), str(self.fork))
        git(self.fork, "checkout", "--quiet", "-b", "xlab", self.base)
        git(self.fork, "checkout", "--quiet", "-b", "feat/a")
        self.write(self.fork, "src/app.ts", "export const a = 'ours';\n")
        self.write(self.fork, ".xlab/patches/a-is-ours.md", "# A is ours\n\n- Branch: `feat/a`\n"
                                                             "- Upstream status: Not yet offered\n")
        self.commit(self.fork, "a is ours")
        git(self.fork, "checkout", "--quiet", "xlab")
        git(self.fork, "merge", "--quiet", "--no-ff", "--no-edit", "feat/a")
        self.write(self.fork, ".xlab/ci.sh", "echo ci\n")
        self.commit(self.fork, "ci")
        git(self.fork, "update-ref", "refs/remotes/origin/xlab", "xlab")
        git(self.fork, "update-ref", "refs/remotes/upstream/master", self.newer)
        self.out = self.dir / "out"
        self.out.mkdir()
        cwd = os.getcwd()
        os.chdir(self.fork)
        self.addCleanup(os.chdir, cwd)

    def write(self, repo, path, text):
        file = repo / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)

    def commit(self, repo, message):
        git(repo, "add", "-A")
        git(repo, "commit", "--quiet", "--allow-empty", "-m", message)
        return git(repo, "rev-parse", "HEAD")

    def lookup(self, green=None, pin=None, pulls=(), passed=None):
        return {"green": ci(self.green) if green is None else green,
                "passed": [{"sha": self.newer, "reason": "check runs: 3 cancelled"}] if passed is None else passed,
                "pin": pin, "pulls": list(pulls)}

    def plan(self, lookup):
        with redirect_stdout(io.StringIO()) as stdout:
            branch = intake_plan.plan(self.out, lookup, now=NOW)
        return branch, stdout.getvalue()

    def files(self):
        return sorted(p.name for p in self.out.iterdir())

    def test_weekly_checkpoint_plan_and_report(self):
        branch, _ = self.plan(self.lookup())
        self.assertEqual(branch, "intake/checkpoint-20261207")
        self.assertEqual(self.files(), ["body.md", "branch", "labels", "sha", "upstream-checkpoint.json"])
        self.assertEqual((self.out / "sha").read_text(), self.green + "\n")
        self.assertEqual((self.out / "labels").read_text().split("\n"),
                         ["upstream", "needs-review: db-migration", "needs-review: conflict", ""])
        record = json.loads((self.out / "upstream-checkpoint.json").read_text())
        self.assertEqual(record, {
            "upstream": "paperclipai/paperclip", "sha": self.green, "date": "2026-12-06T15:00:00Z",
            "source": "weekly", "previous": self.base, "commitCount": 1,
            "ciChecks": {"green": True, **CI},
            "migrations": [{"status": "A", "path": f"{MIG}/0002_more.sql"}],
        })
        body = (self.out / "body.md").read_text()
        self.assertIn(f"# Upstream checkpoint `{self.green[:12]}` into `xlab`", body)
        self.assertIn("It makes no decisions", body)
        self.assertIn(f"A\t{MIG}/0002_more.sql", body)
        self.assertIn("| `src/app.ts` | 1 | `.xlab/patches/a-is-ours.md` |", body)
        self.assertNotIn("src/ui.ts` |", body.split("## Merge conflict map")[1].split("##")[0])
        self.assertIn("| `.xlab/patches/a-is-ours.md` | `src/app.ts` |", body)
        self.assertIn(f"`{self.newer[:12]}`: check runs: 3 cancelled", body)
        self.assertIn("feat: more (#2)", body)
        self.assertIn(intake_plan.dump_record(record), body)
        self.assertNotIn("## Fork CI paths", body)

    def test_records_map_through_their_pull_request_link(self):
        # Records split out of the old shared ledger in one bulk commit still
        # map to their PR's merge commit through the Branch: line.
        git(self.fork, "checkout", "--quiet", "-b", "feat/ui", "xlab")
        self.write(self.fork, "src/ui.ts", "export const ui = 'ours';\n")
        self.commit(self.fork, "ui is ours")
        git(self.fork, "checkout", "--quiet", "xlab")
        git(self.fork, "merge", "--quiet", "--no-ff", "-m", "Merge pull request #7 from fork/feat-ui", "feat/ui")
        self.write(self.fork, ".xlab/patches/ui-is-ours.md",
                   "# UI is ours\n\n- Branch: `feat/ui` ([#7](https://github.com/applyinnovations/paperclip/pull/7))\n"
                   "- Upstream status: Not yet offered\n")
        self.commit(self.fork, "split the ledger")
        git(self.fork, "update-ref", "refs/remotes/origin/xlab", "xlab")
        self.plan(self.lookup())
        body = (self.out / "body.md").read_text()
        self.assertIn("| `src/ui.ts` | 1 | `.xlab/patches/ui-is-ours.md` |", body)
        self.assertIn("| `.xlab/patches/ui-is-ours.md` | `src/ui.ts` |", body)

    def test_record_lists_only_migration_and_schema_paths(self):
        git(self.fork, "update-ref", "refs/remotes/origin/xlab", self.base)
        self.write(self.up, "packages/db/src/schema/b.ts", "export const b = 1;\n")
        self.write(self.up, "packages/db/scripts/bench.ts", "// bench\n")
        later = self.commit(self.up, "schema")
        git(self.fork, "fetch", "--quiet", str(self.up), f"+{later}:refs/remotes/upstream/master")
        self.plan(self.lookup(green=ci(later)))
        record = json.loads((self.out / "upstream-checkpoint.json").read_text())
        self.assertEqual([m["path"] for m in record["migrations"]],
                         [f"{MIG}/0002_more.sql", "packages/db/src/schema/b.ts"])
        body = (self.out / "body.md").read_text()
        self.assertIn("Other paths the broad database rule matches (1;", body)
        self.assertIn("A\tpackages/db/scripts/bench.ts", body)

    def test_clean_checkpoint_has_only_the_upstream_label(self):
        git(self.fork, "update-ref", "refs/remotes/origin/xlab", self.base)
        self.write(self.up, "src/ui.ts", "export const ui = 3;\n")
        clean = self.commit(self.up, "ui 3")
        git(self.fork, "fetch", "--quiet", str(self.up), f"+{clean}:refs/remotes/upstream/master")
        self.plan(self.lookup(green=ci(clean)))
        self.assertIn("needs-review: db-migration", (self.out / "labels").read_text())
        self.assertNotIn("conflict", (self.out / "labels").read_text())
        self.assertIn("The trial merge into `xlab` has no conflicts.", (self.out / "body.md").read_text())

    def test_already_in_xlab_plans_nothing(self):
        git(self.fork, "update-ref", "refs/remotes/origin/xlab", self.newer)
        (self.out / "branch").write_text("stale\n")
        branch, stdout = self.plan(self.lookup(green=ci(self.green)))
        self.assertIsNone(branch)
        self.assertIn("already contains", stdout)
        self.assertEqual(self.files(), [])

    def test_existing_pull_request_plans_nothing(self):
        pulls = [{"branch": "intake/checkpoint-20261130", "sha": self.green, "state": "closed", "number": 4}]
        branch, stdout = self.plan(self.lookup(pulls=pulls))
        self.assertIsNone(branch)
        self.assertIn("#4 (closed) already proposes", stdout)

    def resolved_intake_branch(self, name):
        """An intake branch at the checkpoint plus the Engineer's merge of xlab
        and checkpoint-record commit, as origin/<name>."""
        git(self.fork, "checkout", "--quiet", "-b", name, self.green)
        git(self.fork, "merge", "--quiet", "--no-edit", "-X", "ours", "xlab")
        self.write(self.fork, ".xlab/upstream-checkpoint.json", "{}\n")
        head = self.commit(self.fork, "chore: record checkpoint")
        git(self.fork, "checkout", "--quiet", "xlab")
        git(self.fork, "update-ref", f"refs/remotes/origin/{name}", head)
        return head

    def test_pull_request_with_engineer_commits_still_proposes_its_checkpoint(self):
        head = self.resolved_intake_branch("intake/checkpoint-20261207")
        pulls = [{"branch": "intake/checkpoint-20261207", "sha": head, "state": "open", "number": 6}]
        for run in range(2):  # repeat runs
            with self.subTest(run=run):
                branch, stdout = self.plan(self.lookup(pulls=pulls))
                self.assertIsNone(branch)
                self.assertIn(f"#6 (open) already proposes {self.green}", stdout)
                self.assertEqual(self.files(), [])
        # The same with only the fetched branch (the head commit not here).
        pulls = [{"branch": "intake/checkpoint-20261207", "sha": "f" * 40, "state": "open", "number": 6}]
        branch, _ = self.plan(self.lookup(pulls=pulls))
        self.assertIsNone(branch)
        # A newer checkpoint is not in that pull request: it gets its own.
        branch, _ = self.plan(self.lookup(green=ci(self.newer), pulls=pulls))
        self.assertEqual(branch, f"intake/checkpoint-20261207-{self.newer[:7]}")

    def test_taken_branch_name_gets_the_short_sha(self):
        pulls = [{"branch": "intake/checkpoint-20261207", "sha": self.base, "state": "open", "number": 5}]
        branch, _ = self.plan(self.lookup(pulls=pulls))
        self.assertEqual(branch, f"intake/checkpoint-20261207-{self.green[:7]}")
        git(self.fork, "update-ref", "refs/remotes/origin/intake/checkpoint-20261207", self.base)
        branch, _ = self.plan(self.lookup())
        self.assertEqual(branch, f"intake/checkpoint-20261207-{self.green[:7]}")

    def test_upstream_ref_pin_is_taken_over_the_weekly_commit(self):
        pin = ci(self.newer, source="UPSTREAM_REF")
        self.plan(self.lookup(pin=pin))
        record = json.loads((self.out / "upstream-checkpoint.json").read_text())
        self.assertEqual((record["sha"], record["source"], record["commitCount"]), (self.newer, "UPSTREAM_REF", 2))
        self.assertNotIn("Newer upstream master commits not green", (self.out / "body.md").read_text())

    def test_pin_file_already_in_xlab_is_ignored_with_a_note(self):
        pin = ci(self.base, source=".xlab/upstream-pin.txt")
        self.plan(self.lookup(pin=pin))
        self.assertEqual((self.out / "sha").read_text(), self.green + "\n")
        self.assertIn("Remove it so it cannot hold back a later checkpoint", (self.out / "body.md").read_text())

    def test_refuses_a_pin_that_is_red_or_off_master(self):
        git(self.up, "checkout", "--quiet", "-b", "side", self.base)
        side = self.commit(self.up, "side")
        git(self.fork, "fetch", "--quiet", str(self.up), f"{side}:refs/side")
        cases = {
            "red": (ci(self.newer, green=False, source="UPSTREAM_REF"), "is not green"),
            "off master": (ci(side, source="UPSTREAM_REF"), "is not a commit on upstream master"),
            "unknown": (ci("f" * 40, source=".xlab/upstream-pin.txt"), "is not a commit on upstream master"),
        }
        for name, (pin, error) in cases.items():
            with self.subTest(name), self.assertRaises(intake_plan.PlanError) as raised:
                self.plan(self.lookup(pin=pin))
            self.assertIn(error, str(raised.exception))
            self.assertEqual(self.files(), [])

    def test_no_green_commit_fails(self):
        with self.assertRaises(intake_plan.PlanError) as raised:
            self.plan({"green": None, "passed": [{"sha": self.newer, "reason": "x"}], "pin": None, "pulls": []})
        self.assertIn("no green commit among the newest 1", str(raised.exception))


if __name__ == "__main__":
    unittest.main()

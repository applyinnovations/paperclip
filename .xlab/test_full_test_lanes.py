"""Tests for full_test_lanes.py and the lanes of the test-full pipelines.

python3 -m unittest discover -s .xlab -p 'test_*.py'
"""

import collections
import pathlib
import re
import subprocess
import sys
import unittest

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
import full_test_lanes as lanes_module  # noqa: E402
from full_test_lanes import Shard  # noqa: E402

WORKFLOW = ROOT / ".github/workflows/pr-trusted.yml"
PIPELINE = ROOT / ".xlab/tekton/test-full.yaml"
PR_PIPELINE = ROOT / ".tekton/pr-test-full.yaml"
MAX_LANES_AT_ONCE = 3


class RepositoryLanesTest(unittest.TestCase):
    """The checked-in lanes against upstream's workflow and our pipeline."""

    lanes = lanes_module.load()

    def shards(self):
        return [s for shards in self.lanes.values() for s in shards if s.group != lanes_module.STATIC]

    def test_lanes_run_every_upstream_shard_once(self):
        # An upstream intake that adds a group or changes a shard count fails
        # here until full-test-lanes.txt runs the new shards.
        upstream = lanes_module.upstream_shards(WORKFLOW.read_text())
        self.assertEqual(len(upstream), len(set(upstream)))
        ours = collections.Counter(self.shards())
        self.assertEqual([s for s, n in ours.items() if n > 1], [], "shards in more than one place")
        self.assertEqual(sorted(set(upstream) - set(ours)), [], "upstream shards no lane runs")
        self.assertEqual(sorted(set(ours) - set(upstream)), [], "shards upstream does not have")

    def test_static_checks_run_once(self):
        statics = [lane for lane, shards in self.lanes.items() for s in shards if s.group == lanes_module.STATIC]
        self.assertEqual(len(statics), 1)

    def test_pipeline_starts_every_lane_once(self):
        for pipeline in (PIPELINE, PR_PIPELINE):
            with self.subTest(pipeline=pipeline.name):
                started = re.findall(r"CI_TEST_LANE=(\S+)", pipeline.read_text())
                self.assertEqual(sorted(started), sorted(self.lanes))

    def test_at_most_three_lanes_at_once(self):
        # sirius has about 40 GiB for CI and a lane pod asks for 12.5 GiB
        # (APP-4135).
        for pipeline in (PIPELINE, PR_PIPELINE):
            with self.subTest(pipeline=pipeline.name):
                text = pipeline.read_text()
                self.assertEqual(wave_problems(text), [])
                self.assertEqual(list(lane_tasks(text)), ["lanes", "lanes-wave-2"])

    def test_pr_pipeline_sizes_every_lane_task(self):
        # A lane task without a taskRunSpecs entry runs at nix-v1's 4Gi
        # request and overcommits its node.
        text = PR_PIPELINE.read_text()
        sized = re.findall(r"pipelineTaskName: (\S+)", text)
        self.assertEqual(sorted(sized), sorted(lane_tasks(text)))

    def test_every_lane_plans(self):
        for lane in self.lanes:
            self.assertTrue(lanes_module.plan(self.lanes, lane))


class LaneTask(collections.namedtuple("LaneTask", "section lanes cancel_guard run_after")):
    """A pipeline task that starts lanes: its section (tasks or finally), the
    lanes its matrix starts, whether a when skips it after a cancelled first
    wave, and whether it has a runAfter."""


def lane_tasks(text):
    """{pipeline task name: LaneTask}, in file order, for tasks that start lanes."""
    tasks, section, name, block = {}, None, None, []

    def close():
        lanes = [m.group(1) for line in block for m in [re.search(r"CI_TEST_LANE=(\S+)", line)] if m]
        if name and lanes:
            joined = "\n".join(block)
            tasks[name] = LaneTask(
                section, lanes,
                bool(re.search(r"\$\(tasks\.lanes\.reason\).*notin.*TaskRunCancelled", joined)),
                "runAfter" in joined)

    for line in text.splitlines():
        sectioned = re.match(r"\s*(tasks|finally):\s*$", line)
        named = re.match(r"\s*- name: (\S+)\s*$", line)
        if sectioned or (named and named.group(1) != "SCRIPT"):
            close()
            block = []
            if sectioned:
                section, name = sectioned.group(1), None
            else:
                name = named.group(1)
        block.append(line)
    close()
    return tasks


def wave_problems(text):
    """Why the pipeline could run more than MAX_LANES_AT_ONCE lanes at once,
    or skip a wave it should run. Tekton starts every DAG task without a
    runAfter together, and every finally task together once all DAG tasks have
    ended, failed or not. So the lanes run in two waves only with one lane
    task in tasks and one in finally; finally keeps the second wave running
    after a failed first one, and its when keeps it from starting after a
    cancel."""
    tasks = lane_tasks(text)
    problems = []
    for section in ("tasks", "finally"):
        waves = [name for name, task in tasks.items() if task.section == section]
        if len(waves) != 1:
            problems.append(f"{section} has lane tasks {waves}, want exactly one")
        for name in waves:
            if len(tasks[name].lanes) > MAX_LANES_AT_ONCE:
                problems.append(f"{name} starts {len(tasks[name].lanes)} lanes at once")
    for name, task in tasks.items():
        if task.section not in ("tasks", "finally"):
            problems.append(f"{name} is in neither tasks nor finally")
        if task.section == "finally" and not task.cancel_guard:
            problems.append(f"{name} would start after a cancelled first wave")
        if task.run_after:
            problems.append(f"{name} has a runAfter, which a failed first wave stops")
    return problems


class WaveProblemsTest(unittest.TestCase):
    """wave_problems rejects pipelines that would run the waves together."""

    TWO_WAVES = PIPELINE.read_text()

    def test_checked_in_pipelines_pass(self):
        for pipeline in (PIPELINE, PR_PIPELINE):
            with self.subTest(pipeline=pipeline.name):
                self.assertEqual(wave_problems(pipeline.read_text()), [])

    def test_second_wave_moved_into_tasks_fails(self):
        parallel = self.TWO_WAVES.replace("\n  finally:\n", "\n")
        self.assertNotEqual(parallel, self.TWO_WAVES)
        self.assertEqual(lane_tasks(parallel)["lanes-wave-2"].section, "tasks")
        self.assertIn("tasks has lane tasks ['lanes', 'lanes-wave-2'], want exactly one",
                      wave_problems(parallel))

    def test_second_wave_after_runafter_fails(self):
        # A failed first-wave lane would stop a runAfter task, so lanes 4-5
        # would go unreported.
        chained = self.TWO_WAVES.replace("\n  finally:\n", "\n").replace(
            "    - name: lanes-wave-2\n", "    - name: lanes-wave-2\n      runAfter: [lanes]\n")
        self.assertIn("lanes-wave-2 has a runAfter, which a failed first wave stops",
                      wave_problems(chained))

    def test_second_wave_without_cancel_guard_fails(self):
        unguarded = re.sub(r"\n\s*- \{ input: \$\(tasks\.lanes\.reason\)[^\n]*", "", self.TWO_WAVES)
        self.assertNotEqual(unguarded, self.TWO_WAVES)
        self.assertIn("lanes-wave-2 would start after a cancelled first wave", wave_problems(unguarded))

    def test_four_lanes_in_one_wave_fails(self):
        crowded = self.TWO_WAVES.replace(
            "              - CI_TEST_SCOPE=lane CI_TEST_LANE=3 nix develop path:./.xlab --command .xlab/ci.sh\n",
            "              - CI_TEST_SCOPE=lane CI_TEST_LANE=3 nix develop path:./.xlab --command .xlab/ci.sh\n"
            "              - CI_TEST_SCOPE=lane CI_TEST_LANE=4 nix develop path:./.xlab --command .xlab/ci.sh\n", 1)
        self.assertIn("lanes starts 4 lanes at once", wave_problems(crowded))


class UpstreamShardsTest(unittest.TestCase):
    def workflow(self, general, serialized):
        return (
            "    strategy:\n"
            "      matrix: ${{ fromJSON(x != '' && toJSON(fromJSON(x).jobs.general_tests.matrix) || '"
            + general + "') }}\n"
            "      matrix: ${{ fromJSON(x != '' && toJSON(fromJSON(x).jobs.verify_serialized_server.matrix) || '"
            + serialized + "') }}\n"
        )

    def test_reads_both_default_matrices(self):
        text = self.workflow(
            '{"include":[{"group":"general-chat","shard_index":0,"shard_count":2,"task":"ci:chat"},'
            '{"group":"general-chat","shard_index":1,"shard_count":2,"task":"ci:chat"},'
            '{"group":"general-workspaces-b","group_label":"workspaces-b","task":"ci:workspaces-b"}]}',
            '{"include":[{"shard_index":0,"shard_count":1,"shard_label":"1/1","task":"ci:serialized"}]}',
        )
        self.assertEqual(lanes_module.upstream_shards(text), [
            Shard("general-chat", 1, 2), Shard("general-chat", 2, 2), Shard("general-workspaces-b"),
            Shard("serialized", 1, 1),
        ])

    def test_reads_the_self_hosted_default_after_a_hosted_one(self):
        hosted = '{"include":[{"group":"general-chat","shard_index":0,"shard_count":1,"task":"ci:chat"}]}'
        self_hosted = ('{"include":[{"group":"general-chat","shard_index":0,"shard_count":2,"task":"ci:chat"},'
                       '{"group":"general-chat","shard_index":1,"shard_count":2,"task":"ci:chat"}]}')
        text = self.workflow(hosted + "' || '" + self_hosted, '{"include":[]}')
        self.assertEqual(lanes_module.upstream_shards(text), [Shard("general-chat", 1, 2), Shard("general-chat", 2, 2)])

    def test_missing_matrix_fails(self):
        with self.assertRaisesRegex(ValueError, "verify_serialized_server"):
            lanes_module.upstream_shards(self.workflow('{"include":[]}', "")
                                         .replace("verify_serialized_server", "renamed"))

    def test_entry_without_group_fails(self):
        text = self.workflow('{"include":[{"task":"ci:server"}]}', '{"include":[]}')
        with self.assertRaisesRegex(ValueError, "without a group"):
            lanes_module.upstream_shards(text)


class ParseTest(unittest.TestCase):
    def test_lanes_in_file_order(self):
        lanes = lanes_module.parse(
            "# comment\n\n"
            "2  general-chat  1/3   # trailing\n"
            "1  static\n"
            "2  serialized    2/9\n"
            "1  general-workspaces-b\n"
        )
        self.assertEqual(lanes, {
            "2": [Shard("general-chat", 1, 3), Shard("serialized", 2, 9)],
            "1": [Shard("static"), Shard("general-workspaces-b")],
        })

    def test_rejects_bad_lines(self):
        for line in ("1", "x general-chat", "1 general-chat 0/3", "1 general-chat 4/3",
                     "1 general-chat 1-3", "1 static 1/2", "1 General 1/2", "1 a b c"):
            with self.subTest(line=line), self.assertRaises(ValueError):
                lanes_module.parse(line + "\n")


class CommandTest(unittest.TestCase):
    def test_upstream_commands(self):
        self.assertIsNone(lanes_module.command(Shard("static")))
        self.assertEqual(lanes_module.command(Shard("general-server-without-chat", 1, 12)), [
            "pnpm", "test:run:general", "--", "--group", "general-server-without-chat",
            "--shard-index", "0", "--shard-count", "12"])
        self.assertEqual(lanes_module.command(Shard("serialized", 9, 9)), [
            "pnpm", "test:run:serialized", "--", "--shard-index", "8", "--shard-count", "9"])
        self.assertEqual(lanes_module.command(Shard("general-chat", 3, 3))[-4:], [
            "--shard-index", "2", "--shard-count", "3"])

    def test_only_workspace_groups_cap_workers(self):
        self.assertEqual(lanes_module.command(Shard("general-workspaces-b")), [
            "env", "VITEST_MAX_WORKERS=3", "pnpm", "test:run:general", "--", "--group", "general-workspaces-b"])
        self.assertEqual(lanes_module.command(Shard("general-workspaces-a", 2, 2))[:2],
                         ["env", "VITEST_MAX_WORKERS=3"])
        for shard in (Shard("general-server-without-chat", 1, 12), Shard("general-chat", 1, 3),
                      Shard("serialized", 1, 9)):
            self.assertNotIn("VITEST_MAX_WORKERS=3", " ".join(lanes_module.command(shard)))


class PlanCliTest(unittest.TestCase):
    def run_plan(self, *args):
        return subprocess.run([sys.executable, "-I", str(HERE / "full_test_lanes.py"), *args],
                              capture_output=True, text=True)

    def test_prints_steps_in_order(self):
        result = self.run_plan("plan", "1")
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertEqual(lines[0], "static")
        label, argv = lines[1].split("\t")
        self.assertEqual(label, "general-server-without-chat 1/20")
        self.assertEqual(argv.split()[:3], ["pnpm", "test:run:general", "--"])

    def test_unknown_lane_fails(self):
        result = self.run_plan("plan", "99")
        self.assertEqual(result.returncode, 2)
        self.assertIn("no lane '99'", result.stderr)

    def test_usage(self):
        self.assertEqual(self.run_plan().returncode, 2)


if __name__ == "__main__":
    unittest.main()

"""Contract tests for Tekton PipelineRun and TaskRun timeout budgets.

In Tekton v1, omitting ``timeout`` on a PipelineTask (and omitting
``spec.timeouts.tasks``) leaves ``TaskRun.spec.timeout`` unset when the
PipelineRun reconciler creates the TaskRun. The TaskRun defaulting webhook
then applies ``default-timeout-minutes`` (1h0m0s), silently capping the
TaskRun below a larger ``spec.timeouts.pipeline`` budget and even below an
in-script ``timeout(1)`` limit (APP-4876).
"""

import pathlib
import re
import unittest

REPO = pathlib.Path(__file__).resolve().parent.parent
TEKTON_DIR = REPO / ".tekton"
DEFAULT_TASKRUN_TIMEOUT_SECONDS = 60 * 60

_DURATION_PART_RE = re.compile(r"(\d+)(h|m|s)")
_SCRIPT_TIMEOUT_RE = re.compile(
    r"\btimeout\b(?:\s+--kill-after=(\S+))?(?:\s+-[^\s]+)*\s+(\d+[hms](?:\d+[hms])*)\b"
)


def parse_go_duration_seconds(raw: str) -> int:
    value = raw.strip().strip('"').strip("'")
    if value == "0":
        return 0
    pos = 0
    total = 0
    for match in _DURATION_PART_RE.finditer(value):
        if match.start() != pos:
            raise ValueError(f"Unsupported duration format: {raw!r}")
        amount = int(match.group(1))
        unit = match.group(2)
        total += amount * {"h": 3600, "m": 60, "s": 1}[unit]
        pos = match.end()
    if pos != len(value) or pos == 0:
        raise ValueError(f"Unsupported duration format: {raw!r}")
    return total


def _block_lines(lines: list[str], start_idx: int, parent_indent: int) -> list[str]:
    out: list[str] = []
    for line in lines[start_idx:]:
        stripped = line.lstrip(" ")
        if not stripped or stripped.startswith("#"):
            out.append(line)
            continue
        indent = len(line) - len(stripped)
        if indent <= parent_indent:
            break
        out.append(line)
    return out


def parse_pipelinerun_timeouts(text: str) -> dict:
    """Extract spec.timeouts and pipelineSpec.tasks timeout/SCRIPT fields."""
    lines = text.splitlines()
    timeouts: dict[str, int] = {}
    tasks: list[dict] = []

    for idx, line in enumerate(lines):
        if line == "  timeouts:":
            for sub in _block_lines(lines, idx + 1, parent_indent=2):
                m = re.match(r"^    (pipeline|tasks|finally):\s*(\S+)", sub)
                if m:
                    timeouts[m.group(1)] = parse_go_duration_seconds(m.group(2))
        elif line == "    tasks:":
            task_block = _block_lines(lines, idx + 1, parent_indent=4)
            current: dict | None = None
            current_lines: list[str] = []
            for sub in task_block:
                m = re.match(r"^      - name:\s*(\S+)", sub)
                if m:
                    if current is not None:
                        current["body"] = "\n".join(current_lines)
                        tasks.append(current)
                    current = {"name": m.group(1), "timeout": None, "body": ""}
                    current_lines = [sub]
                elif current is not None:
                    current_lines.append(sub)
                    tm = re.match(r"^        timeout:\s*(\S+)", sub)
                    if tm:
                        current["timeout"] = parse_go_duration_seconds(tm.group(1))
            if current is not None:
                current["body"] = "\n".join(current_lines)
                tasks.append(current)

    for task in tasks:
        script_timeouts: list[tuple[int, int]] = []
        for m in _SCRIPT_TIMEOUT_RE.finditer(task["body"]):
            kill_after = parse_go_duration_seconds(m.group(1)) if m.group(1) else 0
            limit = parse_go_duration_seconds(m.group(2))
            script_timeouts.append((limit, kill_after))
        task["script_timeouts"] = script_timeouts

    return {"timeouts": timeouts, "tasks": tasks}


class TektonTimeoutsContractTest(unittest.TestCase):
    def test_duration_parser(self):
        self.assertEqual(parse_go_duration_seconds("0"), 0)
        self.assertEqual(parse_go_duration_seconds("0s"), 0)
        self.assertEqual(parse_go_duration_seconds("1h0m0s"), 3600)
        self.assertEqual(parse_go_duration_seconds("335m"), 335 * 60)
        self.assertEqual(parse_go_duration_seconds('"265m"'), 265 * 60)

    def test_long_pipelineruns_declare_explicit_task_timeouts(self):
        manifests = sorted(TEKTON_DIR.glob("*.yaml"))
        self.assertTrue(manifests)
        for path in manifests:
            with self.subTest(manifest=path.name):
                parsed = parse_pipelinerun_timeouts(path.read_text())
                timeouts = parsed["timeouts"]
                pipeline_timeout = timeouts.get("pipeline")
                tasks_timeout = timeouts.get("tasks")
                self.assertIsNotNone(
                    pipeline_timeout,
                    f"{path.name} must declare spec.timeouts.pipeline",
                )
                if tasks_timeout is not None:
                    self.assertGreater(tasks_timeout, 0)
                    self.assertLessEqual(
                        tasks_timeout,
                        pipeline_timeout,
                        f"{path.name} spec.timeouts.tasks must be <= spec.timeouts.pipeline",
                    )
                for task in parsed["tasks"]:
                    task_timeout = task["timeout"]
                    if task_timeout is not None:
                        self.assertGreater(
                            task_timeout,
                            0,
                            f"{path.name} task {task['name']!r} timeout must be > 0",
                        )
                        self.assertLessEqual(
                            task_timeout,
                            pipeline_timeout,
                            f"{path.name} task {task['name']!r} timeout must be <= pipeline timeout",
                        )
                        if tasks_timeout is not None:
                            self.assertLessEqual(
                                task_timeout,
                                tasks_timeout,
                                f"{path.name} task {task['name']!r} timeout must be <= spec.timeouts.tasks",
                            )
                    if pipeline_timeout > DEFAULT_TASKRUN_TIMEOUT_SECONDS:
                        self.assertIsNotNone(
                            task_timeout,
                            (
                                f"{path.name} task {task['name']!r} omits timeout despite "
                                f"spec.timeouts.pipeline={pipeline_timeout // 60}m > 60m; "
                                "Tekton defaults unset TaskRun spec.timeout to 1h0m0s"
                            ),
                        )
                        self.assertGreater(
                            task_timeout,
                            DEFAULT_TASKRUN_TIMEOUT_SECONDS,
                            f"{path.name} task {task['name']!r} timeout should exceed 60m default",
                        )

                    effective_task_timeout = (
                        task_timeout
                        if task_timeout is not None
                        else DEFAULT_TASKRUN_TIMEOUT_SECONDS
                    )
                    for limit, kill_after in task["script_timeouts"]:
                        required = limit + kill_after
                        self.assertGreater(
                            effective_task_timeout,
                            required,
                            (
                                f"{path.name} task {task['name']!r} effective TaskRun timeout "
                                f"({effective_task_timeout // 60}m) must exceed SCRIPT timeout "
                                f"({limit // 60}m + {kill_after // 60}m kill-after)"
                            ),
                        )

    def test_pull_request_and_fork_guard_retain_queue_and_script_budgets(self):
        pr = parse_pipelinerun_timeouts((TEKTON_DIR / "pull-request.yaml").read_text())
        self.assertEqual(pr["timeouts"].get("pipeline"), 340 * 60)
        self.assertEqual(pr["timeouts"].get("tasks"), 335 * 60)
        pr_tasks = {t["name"]: t for t in pr["tasks"]}
        self.assertIn("checks", pr_tasks)
        self.assertEqual(pr_tasks["checks"]["timeout"], 335 * 60)
        # 3h queue wait (180m) + 5m clone + 145m script + 1m kill-after = 331m.
        self.assertGreaterEqual(pr_tasks["checks"]["timeout"], (180 + 5 + 145 + 1) * 60)

        fg = parse_pipelinerun_timeouts((TEKTON_DIR / "fork-guard.yaml").read_text())
        self.assertEqual(fg["timeouts"].get("pipeline"), 270 * 60)
        self.assertEqual(fg["timeouts"].get("tasks"), 265 * 60)
        fg_tasks = {t["name"]: t for t in fg["tasks"]}
        self.assertIn("guard", fg_tasks)
        self.assertEqual(fg_tasks["guard"]["timeout"], 265 * 60)
        # 3h queue wait (180m) + 5m clone + 8m script + 1m kill-after = 194m.
        self.assertGreaterEqual(fg_tasks["guard"]["timeout"], (180 + 5 + 8 + 1) * 60)


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""Compact (<= 4 KiB) CI failure digest emitter for .xlab/ci.sh.

Reads Vitest JSON reports from --digest-dir and/or captured step/shard log
files (--log-file), failed shard labels (--failed-shard), and fallback
reproduction commands (--repro-cmd), then prints a bounded summary block at the
end of CI stdout so agents and humans can see every failed test and the exact
local reproduction command without scrolling thousands of log lines.

Stdlib only. Designed to run under `python3 -I`.
"""

from __future__ import annotations

import argparse
import json
import pathlib
import re
import shlex
import sys
from typing import NamedTuple

DEFAULT_MAX_BYTES = 4096
MAX_ERROR_CHARS = 160
MAX_TEST_NAME_CHARS = 120
MAX_EXCERPT_LINES = 15
MAX_EXCERPT_LINE_CHARS = 200

HEADER = "=== CI FAILURE DIGEST ==="
FOOTER = "=== END CI FAILURE DIGEST ==="

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)")
STACK_FRAME_RE = re.compile(r"^\s*(?:at\s+|❯\s+)")
ERROR_HINT_RE = re.compile(
    r"(error TS\d+|ERR_PNPM_|ERR_[A-Z0-9_]+|FAIL\b|AssertionError|TypeError|ReferenceError|"
    r"SyntaxError|RangeError|Error:|FATAL ERROR|Traceback|FAILED \(|Command failed|exited with|"
    r"out of memory|ENOMEM|ENOENT|EACCES|SIGKILL|SIGTERM)",
    re.IGNORECASE,
)

# Vitest terminal summary lines:
#   FAIL  server/src/__tests__/issues.test.ts > issues > creates issue
#   FAIL  [server] server/src/__tests__/issues.test.ts > issues > creates issue
#   FAIL  server/src/__tests__/broken.test.ts [ server/src/__tests__/broken.test.ts ]
VITEST_FAIL_HEADER_RE = re.compile(
    r"^\s*FAIL\s+(?:\[[^\]]+\]\s+)?"
    r"(?P<file>[^\s:\[]+\.(?:test|spec)\.[cm]?[jt]sx?)(?::\d+)?"
    r"(?:\s+>\s+(?P<test>.+?)|\s+\[\s*[^\]]+\s*\])?\s*$"
)

# Vitest progress tree lines (useful when a runner crashes before the final summary):
#   ❯ server/src/__tests__/issues.test.ts (2 tests | 1 failed) 120ms
#   × [server] server/src/__tests__/issues.test.ts (1 test | 1 failed) 80ms
VITEST_FILE_PROGRESS_RE = re.compile(
    r"^\s*[❯×✖✕]\s+(?:\[[^\]]+\]\s+)?"
    r"(?P<file>[^\s:\[]+\.(?:test|spec)\.[cm]?[jt]sx?)\b.*\bfailed\b"
)
VITEST_TEST_PROGRESS_RE = re.compile(
    r"^\s+[×✖✕]\s+(?P<test>.+?)(?:\s+\d+\s*m?s)?\s*$"
)
VITEST_INLINE_ARROW_RE = re.compile(r"^\s*→\s*(?P<err>.+?)\s*$")
VITEST_DIVIDER_RE = re.compile(r"^\s*[⎯─═-]{4,}")
LANE_STEP_RE = re.compile(r"^lane\s+(\d+)\b", re.IGNORECASE)


class FailedTest(NamedTuple):
    file_path: str
    test_name: str
    error: str


def strip_ansi(text: str) -> str:
    return ANSI_RE.sub("", text)


def truncate_chars(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    if limit <= 1:
        return text[:limit]
    return text[: limit - 1].rstrip() + "…"


def one_line_error(raw: str, max_chars: int = MAX_ERROR_CHARS) -> str:
    """Extract the first informative non-empty line from a failure message."""
    cleaned = strip_ansi(raw or "")
    lines = [re.sub(r"\s+", " ", line).strip() for line in cleaned.splitlines()]
    non_empty = [line for line in lines if line]
    if not non_empty:
        return "test failed"
    for line in non_empty:
        if not STACK_FRAME_RE.match(line):
            return truncate_chars(line, max_chars)
    return truncate_chars(non_empty[0], max_chars)


def normalize_rel_path(raw_path: str, repo_root: pathlib.Path | None) -> str:
    """Convert an absolute Vitest test file path into a POSIX repo-relative path."""
    if not raw_path:
        return "<unknown>"
    normalized = raw_path.replace("\\", "/")
    if repo_root is not None:
        root_posix = repo_root.resolve().as_posix().rstrip("/")
        raw_posix = pathlib.PurePosixPath(normalized).as_posix()
        if raw_posix.startswith(root_posix + "/"):
            return raw_posix[len(root_posix) + 1 :]
        # Also handle un-resolved repo_root prefix (e.g. symlinked workdir).
        raw_root_posix = repo_root.as_posix().rstrip("/")
        if raw_root_posix and raw_posix.startswith(raw_root_posix + "/"):
            return raw_posix[len(raw_root_posix) + 1 :]
    return normalized.lstrip("./") if normalized.startswith("./") else normalized


def parse_vitest_report(
    report_path: pathlib.Path,
    repo_root: pathlib.Path | None = None,
) -> list[FailedTest]:
    """Parse one Vitest JSON reporter output file into FailedTest entries."""
    try:
        data = json.loads(report_path.read_text(encoding="utf-8", errors="replace"))
    except (OSError, json.JSONDecodeError, ValueError):
        return []
    if not isinstance(data, dict):
        return []

    failures: list[FailedTest] = []
    test_results = data.get("testResults")
    if not isinstance(test_results, list):
        return failures

    for suite in test_results:
        if not isinstance(suite, dict):
            continue
        rel_path = normalize_rel_path(str(suite.get("name") or ""), repo_root)
        assertions = suite.get("assertionResults")
        suite_failures: list[FailedTest] = []

        if isinstance(assertions, list):
            for assertion in assertions:
                if not isinstance(assertion, dict):
                    continue
                if assertion.get("status") != "failed":
                    continue
                full_name = str(assertion.get("fullName") or "").strip()
                if not full_name:
                    ancestors = [
                        str(a).strip()
                        for a in (assertion.get("ancestorTitles") or [])
                        if str(a).strip()
                    ]
                    title = str(assertion.get("title") or "").strip()
                    parts = [*ancestors, title] if title else ancestors
                    full_name = " > ".join(parts) or "<unnamed test>"
                full_name = truncate_chars(
                    re.sub(r"\s+", " ", strip_ansi(full_name)).strip(),
                    MAX_TEST_NAME_CHARS,
                )
                msgs = assertion.get("failureMessages")
                first_msg = ""
                if isinstance(msgs, list) and msgs:
                    first_msg = str(msgs[0] or "")
                elif isinstance(msgs, str):
                    first_msg = msgs
                error = one_line_error(first_msg)
                suite_failures.append(FailedTest(rel_path, full_name, error))

        if suite_failures:
            failures.extend(suite_failures)
        elif suite.get("status") == "failed":
            msg = str(suite.get("message") or "")
            error = one_line_error(msg) if msg.strip() else "suite failed"
            failures.append(FailedTest(rel_path, "<suite error>", error))

    return failures


def parse_vitest_log(
    log_path: pathlib.Path,
    repo_root: pathlib.Path | None = None,
) -> list[FailedTest]:
    """Parse Vitest terminal output from a captured step/shard log file."""
    try:
        raw_text = log_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return []

    lines = [strip_ansi(line).rstrip() for line in raw_text.splitlines()]
    failures: list[FailedTest] = []
    seen: set[tuple[str, str]] = set()

    def add_failure(file_path: str, test_name: str, error: str) -> None:
        rel_path = normalize_rel_path(file_path, repo_root)
        clean_name = truncate_chars(
            re.sub(r"\s+", " ", test_name).strip() or "<suite error>",
            MAX_TEST_NAME_CHARS,
        )
        key = (rel_path, clean_name)
        if key in seen:
            return
        seen.add(key)
        failures.append(FailedTest(rel_path, clean_name, one_line_error(error)))

    # Pass 1: Vitest final `FAIL <file> > <test>` / `FAIL <file> [ <file> ]` blocks.
    for idx, line in enumerate(lines):
        match = VITEST_FAIL_HEADER_RE.match(line)
        if not match:
            continue
        file_path = match.group("file")
        test_name = (match.group("test") or "").strip() or "<suite error>"
        error_msg = ""
        for look_idx in range(idx + 1, min(idx + 8, len(lines))):
            nxt = lines[look_idx].strip()
            if not nxt:
                if error_msg:
                    break
                continue
            if VITEST_FAIL_HEADER_RE.match(lines[look_idx]) or VITEST_DIVIDER_RE.match(lines[look_idx]):
                break
            if STACK_FRAME_RE.match(nxt):
                continue
            error_msg = nxt
            break
        add_failure(file_path, test_name, error_msg or ("suite failed" if test_name == "<suite error>" else "test failed"))

    # Pass 2: Progress tree lines (`❯ file.test.ts (... failed)` + `  × test name`).
    current_file: str | None = None
    for idx, line in enumerate(lines):
        file_match = VITEST_FILE_PROGRESS_RE.match(line)
        if file_match:
            current_file = file_match.group("file")
            continue
        if not line.strip() or VITEST_DIVIDER_RE.match(line):
            current_file = None
            continue
        if current_file is None:
            continue
        test_match = VITEST_TEST_PROGRESS_RE.match(line)
        if not test_match:
            continue
        error_msg = "test failed"
        if idx + 1 < len(lines):
            arrow = VITEST_INLINE_ARROW_RE.match(lines[idx + 1])
            if arrow:
                error_msg = arrow.group("err")
        add_failure(current_file, test_match.group("test"), error_msg)

    return failures


def collect_vitest_failures(
    digest_dir: pathlib.Path | None,
    repo_root: pathlib.Path | None = None,
    log_files: list[pathlib.Path] = (),
) -> list[FailedTest]:
    """Read vitest-*.json reports and captured logs, deduplicating failures."""
    seen: set[tuple[str, str]] = set()
    deduped: list[FailedTest] = []

    def merge(entries: list[FailedTest]) -> None:
        for entry in entries:
            key = (entry.file_path, entry.test_name)
            if key in seen:
                continue
            seen.add(key)
            deduped.append(entry)

    if digest_dir is not None and digest_dir.is_dir():
        for report_path in sorted(digest_dir.glob("vitest-*.json")):
            merge(parse_vitest_report(report_path, repo_root=repo_root))

    for log_path in log_files:
        merge(parse_vitest_log(log_path, repo_root=repo_root))

    return deduped


def extract_log_excerpt(
    log_files: list[pathlib.Path],
    max_lines: int = MAX_EXCERPT_LINES,
) -> list[str]:
    """Extract informative error lines (or tail lines) from step log files."""
    all_lines: list[str] = []
    for path in log_files:
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for raw in text.splitlines():
            clean = strip_ansi(raw).rstrip()
            if clean.strip():
                all_lines.append(clean)

    if not all_lines:
        return []

    error_lines = [line for line in all_lines if ERROR_HINT_RE.search(line)]
    chosen = error_lines[-max_lines:] if error_lines else all_lines[-max_lines:]
    return [truncate_chars(line.strip(), MAX_EXCERPT_LINE_CHARS) for line in chosen]


def unique_failed_files(failures: list[FailedTest]) -> list[str]:
    files: list[str] = []
    seen: set[str] = set()
    for failure in failures:
        if failure.file_path not in seen:
            seen.add(failure.file_path)
            files.append(failure.file_path)
    return files


def default_reproduce_command(step: str) -> str | None:
    stripped = step.strip()
    lower = stripped.lower()
    if lower.startswith("xlab-scripts"):
        return "python3 -m unittest discover -s .xlab -p 'test_*.py'"
    if lower.startswith("typecheck"):
        return ".xlab/dev.sh typecheck"
    if lower.startswith("install"):
        return ".xlab/dev.sh install"
    if lower.startswith("build"):
        return ".xlab/dev.sh run pnpm -r build"
    if lower.startswith("preflight"):
        return ".xlab/dev.sh run pnpm run preflight:workspace-links"
    lane_match = LANE_STEP_RE.match(stripped)
    if lane_match:
        lane_num = lane_match.group(1)
        return f"CI_TEST_SCOPE=lane CI_TEST_LANE={lane_num} nix develop path:./.xlab --command .xlab/ci.sh"
    if lower in ("test", "full"):
        return ".xlab/dev.sh run pnpm test:run"
    return None


def _utf8_len(text: str) -> int:
    return len(text.encode("utf-8"))


def _build_reproduce_lines(
    failed_files: list[str],
    step: str,
    budget_bytes: int,
    repro_cmds: list[str] = (),
) -> list[str]:
    """Build the 'Reproduce locally:' block fitting within budget_bytes."""
    clean_repro_cmds: list[str] = []
    seen_cmds: set[str] = set()
    for raw in repro_cmds:
        cmd = re.sub(r"\s+", " ", strip_ansi(str(raw))).strip()
        if cmd and cmd not in seen_cmds:
            seen_cmds.add(cmd)
            clean_repro_cmds.append(cmd)

    if failed_files:
        prefix = "  .xlab/dev.sh test"
        selected: list[str] = []
        omitted = 0
        for idx, file_path in enumerate(failed_files):
            token = shlex.quote(file_path)
            candidate_cmd = f"{prefix} {' '.join([*selected, token])}"
            remaining = len(failed_files) - (idx + 1)
            suffix_line = f"  # (+{remaining} more failed files)" if remaining > 0 else ""
            block_lines = ["Reproduce locally:", candidate_cmd]
            if suffix_line:
                block_lines.append(suffix_line)
            block_text = "\n".join(block_lines) + "\n"
            if selected and _utf8_len(block_text) > budget_bytes:
                omitted = len(failed_files) - len(selected)
                break
            selected.append(token)
        lines = ["Reproduce locally:", f"{prefix} {' '.join(selected)}"]
        if omitted > 0:
            lines.append(f"  # (+{omitted} more failed files)")
        return lines

    if clean_repro_cmds:
        lines = ["Reproduce locally:"]
        for idx, cmd in enumerate(clean_repro_cmds):
            candidate = [*lines, f"  {cmd}"]
            remaining = len(clean_repro_cmds) - (idx + 1)
            check_lines = (
                [*candidate, f"  # (+{remaining} more commands)"]
                if remaining > 0
                else candidate
            )
            if len(lines) > 1 and _utf8_len("\n".join(check_lines) + "\n") > budget_bytes:
                lines.append(f"  # (+{remaining + 1} more commands)")
                break
            lines = candidate
        if _utf8_len("\n".join(lines) + "\n") <= budget_bytes:
            return lines
        # Even the first command exceeded budget_bytes; fall back to step command if shorter.

    cmd = default_reproduce_command(step)
    if not cmd:
        return []
    lines = ["Reproduce locally:", f"  {cmd}"]
    if _utf8_len("\n".join(lines) + "\n") <= budget_bytes:
        return lines
    return []


def format_digest(
    *,
    step: str,
    exit_code: int,
    failures: list[FailedTest] = (),
    failed_shards: list[str] = (),
    log_excerpt: list[str] = (),
    repro_cmds: list[str] = (),
    max_bytes: int = DEFAULT_MAX_BYTES,
) -> str:
    """Render the bounded CI failure digest guaranteed <= max_bytes UTF-8 bytes."""
    step_label = re.sub(r"\s+", " ", strip_ansi(step or "unknown")).strip() or "unknown"
    failures_list = list(failures)
    shards_list = [
        re.sub(r"\s+", " ", strip_ansi(s)).strip()
        for s in failed_shards
        if str(s).strip()
    ]
    excerpt_list = [
        re.sub(r"\s+", " ", strip_ansi(line)).strip()
        for line in log_excerpt
        if str(line).strip()
    ]

    header_lines = [
        HEADER,
        f"Failed step: {step_label} (exit {exit_code})",
    ]
    footer_lines = [FOOTER]

    base_bytes = _utf8_len("\n".join([*header_lines, *footer_lines]) + "\n")
    if base_bytes >= max_bytes:
        # Degenerate tiny max_bytes: truncate step label so header+footer fit.
        minimal = f"{HEADER}\n{FOOTER}\n"
        if _utf8_len(minimal) >= max_bytes:
            return minimal.encode("utf-8")[:max_bytes].decode("utf-8", errors="ignore")
        avail_for_step = max_bytes - _utf8_len(minimal) - _utf8_len(f"Failed step:  (exit {exit_code})\n")
        if avail_for_step > 4:
            trimmed_step = step_label.encode("utf-8")[: avail_for_step - 3].decode("utf-8", errors="ignore") + "…"
            return f"{HEADER}\nFailed step: {trimmed_step} (exit {exit_code})\n{FOOTER}\n"
        return minimal

    remaining_budget = max_bytes - base_bytes

    failed_files = unique_failed_files(failures_list)
    # Reserve up to a third of remaining budget (min 256 B if available) for Reproduce locally.
    repro_budget = min(remaining_budget, max(256, remaining_budget // 3))
    repro_lines = _build_reproduce_lines(
        failed_files,
        step_label,
        repro_budget,
        repro_cmds=list(repro_cmds),
    )
    repro_bytes = _utf8_len("\n".join(repro_lines) + "\n") if repro_lines else 0
    if repro_bytes > remaining_budget:
        repro_lines = []
        repro_bytes = 0
    body_budget = remaining_budget - repro_bytes

    body_lines: list[str] = []
    used_body_bytes = 0

    def try_add_section(title: str, item_lines: list[str], truncated_noun: str) -> None:
        nonlocal used_body_bytes
        if not item_lines:
            return
        title_cost = _utf8_len(title + "\n")
        if used_body_bytes + title_cost > body_budget:
            return
        body_lines.append(title)
        used_body_bytes += title_cost

        for idx, line in enumerate(item_lines):
            left_after = len(item_lines) - (idx + 1)
            line_cost = _utf8_len(line + "\n")
            trunc_marker = f"  ... (+{left_after + 1} more {truncated_noun} truncated)"
            trunc_cost = _utf8_len(trunc_marker + "\n")

            if left_after > 0:
                next_trunc = f"  ... (+{left_after} more {truncated_noun} truncated)"
                need = line_cost + _utf8_len(next_trunc + "\n")
                if used_body_bytes + need > body_budget:
                    if used_body_bytes + trunc_cost <= body_budget:
                        body_lines.append(trunc_marker)
                        used_body_bytes += trunc_cost
                    return
            else:
                if used_body_bytes + line_cost > body_budget:
                    if used_body_bytes + trunc_cost <= body_budget:
                        body_lines.append(trunc_marker)
                        used_body_bytes += trunc_cost
                    return

            body_lines.append(line)
            used_body_bytes += line_cost

    if failures_list:
        test_lines = [
            f"  - {f.file_path} :: {f.test_name} — {f.error}"
            for f in failures_list
        ]
        try_add_section(f"Failed test files ({len(failed_files)}):", test_lines, "failures")

    if shards_list:
        shard_lines = [f"  - {s}" for s in shards_list]
        try_add_section(f"Failed shards ({len(shards_list)}):", shard_lines, "shards")

    if excerpt_list and (not failures_list or used_body_bytes < body_budget - 128):
        excerpt_formatted = [f"  {line}" for line in excerpt_list]
        try_add_section("Failure excerpt:", excerpt_formatted, "lines")

    full_lines = [*header_lines, *body_lines, *repro_lines, *footer_lines]
    result = "\n".join(full_lines) + "\n"

    # Hard guarantee: strictly <= max_bytes UTF-8 bytes.
    while _utf8_len(result) > max_bytes and body_lines:
        body_lines.pop()
        result = "\n".join([*header_lines, *body_lines, *repro_lines, *footer_lines]) + "\n"
    while _utf8_len(result) > max_bytes and repro_lines:
        repro_lines.pop()
        result = "\n".join([*header_lines, *body_lines, *repro_lines, *footer_lines]) + "\n"
    return result


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Emit a compact <= 4 KiB CI failure digest from Vitest JSON and step logs."
    )
    parser.add_argument("--step", required=True, help="Name of the failed CI step.")
    parser.add_argument("--exit-code", type=int, required=True, help="Non-zero exit code.")
    parser.add_argument(
        "--digest-dir",
        type=pathlib.Path,
        default=None,
        help="Directory containing vitest-*.json reporter files.",
    )
    parser.add_argument(
        "--repo-root",
        type=pathlib.Path,
        default=None,
        help="Repository root used to strip absolute prefixes from test file paths.",
    )
    parser.add_argument(
        "--log-file",
        type=pathlib.Path,
        action="append",
        default=[],
        help="Optional step/shard log file(s) to parse Vitest failures and excerpts from.",
    )
    parser.add_argument(
        "--failed-shard",
        action="append",
        default=[],
        help="Optional failed shard label(s) (e.g. from CI_TEST_SCOPE=lane).",
    )
    parser.add_argument(
        "--repro-cmd",
        action="append",
        default=[],
        help="Optional fallback reproduction command(s) when no specific test file was parsed.",
    )
    parser.add_argument(
        "--max-bytes",
        type=int,
        default=DEFAULT_MAX_BYTES,
        help=f"Maximum UTF-8 byte length of the digest (default: {DEFAULT_MAX_BYTES}).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    failures = collect_vitest_failures(
        args.digest_dir,
        repo_root=args.repo_root,
        log_files=args.log_file,
    )
    excerpt = extract_log_excerpt(args.log_file) if args.log_file else []
    digest = format_digest(
        step=args.step,
        exit_code=args.exit_code,
        failures=failures,
        failed_shards=args.failed_shard,
        log_excerpt=excerpt,
        repro_cmds=args.repro_cmd,
        max_bytes=args.max_bytes,
    )
    sys.stdout.write(digest)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

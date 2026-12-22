#!/usr/bin/env python3
"""Run the fork's .xlab/test_*.py modules in parallel (APP-8312).

    python3 .xlab/run_xlab_tests.py [MODULE.py ...]

Each module runs in its own interpreter with exactly the semantics of
`python3 -m unittest discover -s .xlab -p MODULE.py` (top-level directory
.xlab, so tests import their siblings), up to XLAB_TESTS_WORKERS at a time
(default min(4, CPUs)). Serially the 20-odd modules took 77-110 s in
test-affected on a loaded node; most of that is subprocess, git and bash
fixtures waiting on I/O, so a few modules side by side finish in about the
time of the slowest one.

Modules start longest first (by file size, a cheap proxy for run time).
A passing module prints one line; a failing one prints its whole output. Exits
1 when any module fails or errors, 2 when there is nothing to run.

Every module builds its fixtures under its own tempfile.TemporaryDirectory()
and binds no ports, so modules do not share paths and can run side by side.

Stdlib only.
"""

import concurrent.futures
import os
import pathlib
import re
import subprocess
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent
RAN_RE = re.compile(r"^Ran (\d+) tests? in ", re.MULTILINE)
DEFAULT_MAX_WORKERS = 4


def worker_count(env=None, cpus=None):
    """XLAB_TESTS_WORKERS when it is a positive integer, else min(4, CPUs)."""
    env = os.environ if env is None else env
    raw = (env.get("XLAB_TESTS_WORKERS") or "").strip()
    if raw:
        if not raw.isdigit() or int(raw) < 1:
            raise ValueError(f"XLAB_TESTS_WORKERS must be a positive integer (got {raw!r})")
        return int(raw)
    cpus = os.cpu_count() if cpus is None else cpus
    return max(1, min(DEFAULT_MAX_WORKERS, cpus or 1))


def discover_modules(directory=HERE):
    """test_*.py in directory, largest first."""
    modules = sorted(pathlib.Path(directory).glob("test_*.py"))
    return sorted(modules, key=lambda p: (-p.stat().st_size, p.name))


def run_module(module, directory=HERE):
    """Run one module under unittest discovery; return (name, rc, seconds, output)."""
    start = time.monotonic()
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    proc = subprocess.run(
        [
            sys.executable, "-m", "unittest", "discover",
            "-s", str(directory), "-t", str(directory), "-p", module.name,
        ],
        cwd=str(directory.parent),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    return module.name, proc.returncode, time.monotonic() - start, proc.stdout


def main(argv):
    directory = HERE
    if len(argv) > 1:
        modules = [directory / pathlib.Path(arg).name for arg in argv[1:]]
        missing = [m.name for m in modules if not m.is_file()]
        if missing:
            print(f"run_xlab_tests: no such module: {', '.join(missing)}", file=sys.stderr)
            return 2
    else:
        modules = discover_modules(directory)
    if not modules:
        print(f"run_xlab_tests: no test_*.py in {directory}", file=sys.stderr)
        return 2
    try:
        workers = min(worker_count(), len(modules))
    except ValueError as exc:
        print(f"run_xlab_tests: {exc}", file=sys.stderr)
        return 2

    start = time.monotonic()
    print(f"::: xlab-scripts: {len(modules)} modules, {workers} at a time", flush=True)
    failed, total_tests = [], 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        futures = [pool.submit(run_module, module, directory) for module in modules]
        for future in concurrent.futures.as_completed(futures):
            name, rc, seconds, output = future.result()
            ran = RAN_RE.search(output)
            count = int(ran.group(1)) if ran else 0
            total_tests += count
            if rc == 0:
                print(f"ok   {name} ({count} tests, {seconds:.1f}s)", flush=True)
            else:
                failed.append(name)
                print(f"FAIL {name} (exit {rc}, {seconds:.1f}s)\n{output.rstrip()}\n", flush=True)
    elapsed = time.monotonic() - start
    if failed:
        print(f"::: xlab-scripts: {len(failed)} of {len(modules)} modules failed in {elapsed:.1f}s: {', '.join(sorted(failed))}", flush=True)
        return 1
    print(f"::: xlab-scripts: {total_tests} tests in {len(modules)} modules passed in {elapsed:.1f}s", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

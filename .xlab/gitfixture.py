"""Shared setup for the .xlab tests that build throwaway git repositories.

Not a test module (unittest discovery only collects test_*.py).
"""

import os
import pathlib
import tempfile

IDENTITY = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@t", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull}
# commit, merge and fetch otherwise start `git maintenance run --auto --detach`,
# a background git that can outlive the test and race the fixture's cleanup.
NO_BACKGROUND = {"maintenance.auto": "false", "gc.auto": "0", "gc.autoDetach": "false"}


def git_env(base):
    """base plus the test identity and NO_BACKGROUND, appended to any
    GIT_CONFIG_COUNT entries base already has."""
    env = {**base, **IDENTITY}
    count = int(env.get("GIT_CONFIG_COUNT") or 0)
    for i, (key, value) in enumerate(NO_BACKGROUND.items(), count):
        env[f"GIT_CONFIG_KEY_{i}"], env[f"GIT_CONFIG_VALUE_{i}"] = key, value
    env["GIT_CONFIG_COUNT"] = str(count + len(NO_BACKGROUND))
    return env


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


def fixture_dir(test):
    """A temporary directory deleted after test, as a pathlib.Path.

    Before the delete, fails the test if a process is still running in it.
    If the delete fails, the error names what was left behind and what was
    running, so the writer can be identified. It still fails the test.
    """
    tmp = tempfile.TemporaryDirectory()
    path = pathlib.Path(tmp.name)

    def cleanup():
        try:
            tmp.cleanup()
        except OSError as e:
            where = e.filename or tmp.name
            try:
                left = sorted(os.listdir(where))
            except OSError as listing:
                left = [f"(cannot list: {listing})"]
            raise OSError(e.errno, f"{e.strerror}; left in it: {left}; "
                                   f"running in the fixture: {processes_in(path)}", where) from e

    def nothing_running():
        running = processes_in(path)
        if running:
            test.fail("still running in the fixture: " + "; ".join(f"{pid} {cmd}" for pid, cmd in running))

    test.addCleanup(cleanup)
    # Cleanups run last-in first-out, so this runs before the delete.
    test.addCleanup(nothing_running)
    return path

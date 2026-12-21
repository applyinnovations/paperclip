"""Find a real git binary for the .xlab tests' throwaway repositories.

Agent sandboxes put a `git` launcher first on PATH. It is a node script
(`#!/usr/bin/env node`) that looks for "the real git" on PATH, minus its own
directory. Tests that put stubs on PATH break it: a mock `node` runs the
launcher instead of node, and a `git` stub that calls the launcher is found
again as "the real git" (`launcher_recursion_rejected`). The temp repos never
talk to a remote, so the tests call the git binary directly.
"""

import os
import shutil


def _is_script(path):
    try:
        with open(path, "rb") as fh:
            return fh.read(2) == b"#!"
    except OSError:
        return True


def real_git():
    """Absolute path of the first git on PATH that is a binary, not a wrapper script.

    Falls back to whatever `git` resolves to, so a machine whose only git is
    a script still runs the tests as before.
    """
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        candidate = os.path.join(directory or ".", "git")
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK) and not _is_script(candidate):
            return os.path.abspath(candidate)
    return shutil.which("git")

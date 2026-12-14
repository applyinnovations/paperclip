#!/usr/bin/env python3
"""Keep the fork's carried patches generic: the fork-guard pull request check.

    fork_guard.py check BASE [HEAD]   fail a pull request that breaks a rule
    fork_guard.py report [REV]        list the deny-list matches in the tree at
                                      REV (default HEAD) that its upstream
                                      reference does not have; never fails
    fork_guard.py patches [REV]       print the carried-patch table built from
                                      .xlab/patches/ at REV (default HEAD) and
                                      the upstream commit it is based on;
                                      never fails on content

    fork_guard.py stats [REV] [--json] [--as-of YYYY-MM-DD]
                                      report patch counts and review dates

The upstream reference of a revision is the newest upstream commit it
contains, from upstream's own history: the newest upstream master commit
it contains (a weekly or expedited checkpoint), unless that is older than
the newest upstream stable release it contains (release tags are cut on a
branch off master), in which case that release. A revision with no master
commit newer than its release, such as xlab before its first checkpoint,
keeps the release.

`check` compares HEAD with its merge base with BASE (the target branch) and
fails when the pull request:

  1. migrations: adds, edits or deletes anything under MIGRATIONS (SQL,
     journal, snapshots) unless the path then matches, byte for byte, HEAD's
     upstream reference. The fork never authors a migration; an upstream
     intake brings upstream's unchanged, released or not.
  2. deployment names: adds a line (or a file path) outside .xlab/ and
     .tekton/ that contains a term from .xlab/fork-guard-denylist.txt, unless
     the upstream reference has that same line in that file.
  3. patch record: changes anything outside .xlab/, .tekton/ and OWNERS
     without adding, editing or deleting a .xlab/patches/<slug>.md. Not
     applied to an upstream intake, whose upstream reference BASE does not
     contain yet. Always: every added or edited file under .xlab/patches/
     must be <slug>.md with slug [a-z0-9-]+, one "# " title, non-empty
     "Branch:" and "Upstream status:" lines and exactly one "Disposition:"
     line whose value is one of DISPOSITIONS (optionally in backticks,
     optionally followed by a rationale), and the retired shared ledger
     .xlab/PATCHES.md must not come back. Patch files are read with git show,
     as data; nothing in them is executed.
  4. outside upstream intakes, grows beyond the carried patch ceiling
     relative to the merge base or adds records above target without a bounded
     Review-by date and a Why-not-Layer-0 rationale.

Upstream's release tags and master are fetched from FORK_GUARD_UPSTREAM_URL
(default upstream on GitHub) into refs/fork-guard/upstream-tags/ and
MASTER_REF unless FORK_GUARD_NO_FETCH=1. The deny-list is read from BASE (falling back to HEAD
when BASE predates it). Stdlib only. Exit status: 0 pass, 1 violations,
2 usage or git errors.
"""

import argparse
import codecs
from datetime import date
import json
import os
import re
import subprocess
import sys
from typing import NamedTuple

UPSTREAM_URL = "https://github.com/paperclipai/paperclip.git"
TAGS_NS = "refs/fork-guard/upstream-tags/"
MASTER_REF = "refs/fork-guard/upstream-master"
RELEASE_RE = re.compile(r"^v(\d+)\.(\d+)\.(\d+)$")
MIGRATIONS = "packages/db/src/migrations/"
FORK_DIRS = (".xlab/", ".tekton/")
FORK_FILES = ("OWNERS",)
PATCHES_DIR = ".xlab/patches/"
PATCH_COUNT_CEILING = 185
PATCH_COUNT_TARGET = 15
PATCH_FILE_RE = re.compile(r"^\.xlab/patches/([a-z0-9-]+)\.md$")
LEGACY_LEDGER = ".xlab/PATCHES.md"
# paperclip-bootstrap docs/FORK.md: what happens to a carried patch.
DISPOSITIONS = ("drop-on-upstream", "upstream-pr", "decouple-plugin", "keep-minimal")
DISPOSITION_RE = re.compile(r"^(`?)([a-z-]+)\1(?:\s.*)?$")
DENYLIST = ".xlab/fork-guard-denylist.txt"


class GitError(Exception):
    pass


def git(*args, check=True):
    result = subprocess.run(["git", *args], capture_output=True)
    if check and result.returncode != 0:
        raise GitError(f"git {' '.join(args)}: {result.stderr.decode(errors='replace').strip()}")
    return result


def out(*args):
    return git(*args).stdout.decode(errors="replace").strip()


def is_ancestor(a, b):
    return git("merge-base", "--is-ancestor", a, b, check=False).returncode == 0


def is_fork_path(path):
    return path.startswith(FORK_DIRS) or path in FORK_FILES


# --- deny-list -------------------------------------------------------------

def parse_denylist(text):
    terms = []
    for line in text.splitlines():
        line = line.split("#", 1)[0].strip()
        if line:
            terms.append(line)
    return terms


def compile_terms(terms):
    patterns = []
    for term in terms:
        body = r"[\s._-]+".join(re.escape(word) for word in term.split())
        patterns.append((term, re.compile(body, re.IGNORECASE)))
    return patterns


def _boundary(before, first, last, after):
    # Before the term: start, a non-alphanumeric, or a camelCase hump
    # (lowercase or digit, then the term starting uppercase).
    ok_before = (not before or not before.isalnum()
                 or ((before.islower() or before.isdigit()) and first.isupper()))
    # After the term: end, a non-alphanumeric, or a camelCase hump (the
    # term ending lowercase, then uppercase).
    ok_after = not after or not after.isalnum() or (last.islower() and after.isupper())
    return ok_before and ok_after


def find_terms(patterns, text):
    """Deny-list terms that occur in text as whole words."""
    hits = []
    for term, pattern in patterns:
        for m in pattern.finditer(text):
            s, e = m.start(), m.end()
            before = text[s - 1] if s else ""
            after = text[e] if e < len(text) else ""
            if _boundary(before, text[s], text[e - 1], after):
                hits.append(term)
                break
    return hits


def load_denylist(*refs):
    for ref in refs:
        result = git("show", f"{ref}:{DENYLIST}", check=False)
        if result.returncode == 0:
            return parse_denylist(result.stdout.decode(errors="replace"))
    # Not committed anywhere yet: the copy beside this script.
    local = os.path.join(os.path.dirname(os.path.abspath(__file__)), os.path.basename(DENYLIST))
    if os.path.exists(local):
        with open(local, encoding="utf-8") as f:
            return parse_denylist(f.read())
    raise GitError(f"{DENYLIST} not found in {' or '.join(refs)}")


# --- upstream releases -----------------------------------------------------

def fetch_upstream_tags():
    if os.environ.get("FORK_GUARD_NO_FETCH") == "1":
        return
    url = os.environ.get("FORK_GUARD_UPSTREAM_URL", UPSTREAM_URL)
    # Trees only: the blobs compared below belong to an upstream commit HEAD
    # contains, so the checkout already has them.
    git("fetch", "--quiet", "--no-tags", "--filter=blob:none", url, f"+refs/tags/v*:{TAGS_NS}v*",
        f"+refs/heads/master:{MASTER_REF}")


def releases():
    names = out("for-each-ref", "--format=%(refname)", TAGS_NS).splitlines()
    tags = []
    for ref in names:
        m = RELEASE_RE.match(ref[len(TAGS_NS):])
        if m:
            tags.append((tuple(int(x) for x in m.groups()), ref))
    return [ref for _, ref in sorted(tags, reverse=True)]


def newest_release_in(rev):
    for ref in releases():
        if is_ancestor(ref, rev):
            return ref
    return None


class Reference:
    """An upstream commit a revision contains, and how to name it."""

    def __init__(self, rev, name):
        self.rev, self.name = rev, name

    def __str__(self):
        return self.name


def newest_master_commit_in(rev):
    if git("rev-parse", "--verify", "--quiet", f"{MASTER_REF}^{{commit}}", check=False).returncode != 0:
        return None
    result = git("merge-base", rev, MASTER_REF, check=False)
    return result.stdout.decode().strip() or None


def upstream_reference(rev):
    """The newest upstream commit rev contains (module docstring), or None."""
    release = newest_release_in(rev)
    checkpoint = newest_master_commit_in(rev)
    if checkpoint and not (release and is_ancestor(checkpoint, release)):
        return Reference(checkpoint, f"master@{checkpoint[:12]}")
    if release:
        return Reference(release, release[len(TAGS_NS):])
    return None


def tree_entries(rev, prefix):
    """{path: (mode, oid)} for files under prefix at rev."""
    entries = {}
    raw = git("ls-tree", "-r", "-z", rev, "--", prefix).stdout.decode(errors="surrogateescape")
    for record in raw.split("\0"):
        if record:
            meta, path = record.split("\t", 1)
            mode, _, oid = meta.split()
            entries[path] = (mode, oid)
    return entries


def file_lines(rev, path):
    result = git("show", f"{rev}:{path}", check=False)
    if result.returncode != 0:
        return set()
    return set(result.stdout.decode(errors="replace").splitlines())


# --- diff ------------------------------------------------------------------

def changed_paths(base, head):
    raw = git("diff", "--name-only", "--no-renames", "-z", base, head).stdout
    return [p for p in raw.decode(errors="surrogateescape").split("\0") if p]


def added_paths(base, head, diff_filter="A"):
    raw = git("diff", "--name-only", "--no-renames", f"--diff-filter={diff_filter}", "-z", base, head).stdout
    return [p for p in raw.decode(errors="surrogateescape").split("\0") if p]


def added_lines(base, head):
    """Yield (path, line number, text) for lines HEAD adds outside fork dirs."""
    excludes = [f":(exclude){d}" for d in FORK_DIRS] + [f":(exclude){f}" for f in FORK_FILES]
    proc = subprocess.Popen(
        ["git", "-c", "core.quotePath=false", "diff", "--no-renames", "--no-color", "--no-ext-diff",
         "-U0", "--src-prefix=a/", "--dst-prefix=b/", base, head, "--", ".", *excludes],
        stdout=subprocess.PIPE)
    path, lineno, header = None, 0, False
    for raw in proc.stdout:
        line = raw.decode(errors="replace").rstrip("\n")
        if line.startswith("diff --git "):
            path, header = None, True
        elif header and line.startswith("+++ "):
            target = line[4:]
            path = None if target == "/dev/null" else unquote(target)[2:]
        elif line.startswith("@@"):
            header = False
            m = re.match(r"@@ -\S+ \+(\d+)", line)
            lineno = int(m.group(1)) if m else 0
        elif not header and line.startswith("+") and path is not None:
            yield path, lineno, line[1:]
            lineno += 1
    if proc.wait() != 0:
        raise GitError(f"git diff {base} {head} failed")


def unquote(path):
    """A path as git quotes it ("b/caf\\303\\251"), unquoted."""
    if not (path.startswith('"') and path.endswith('"')):
        return path
    return codecs.escape_decode(path[1:-1].encode())[0].decode(errors="replace")


# --- rules -----------------------------------------------------------------

def check_migrations(head, reference, changed):
    touched = [p for p in changed if p.startswith(MIGRATIONS)]
    if not touched:
        return []
    ours = tree_entries(head, MIGRATIONS)
    theirs = tree_entries(reference.rev, MIGRATIONS) if reference else {}
    where = reference.name if reference else "no upstream commit (HEAD contains none)"
    problems = []
    for path in touched:
        if ours.get(path) != theirs.get(path):
            state = "deletes" if path not in ours else "adds or edits"
            problems.append(f"{path}: {state} a migration that differs from upstream {where}")
    return problems


def scan_name_hits(merge_base, head, patterns, added):
    """Return (line_hits, file_hits) matching deny-list terms outside fork dirs."""
    line_hits = []
    for path, lineno, text in added_lines(merge_base, head):
        hits = find_terms(patterns, text)
        if hits:
            line_hits.append((path, lineno, text, hits))
    file_hits = []
    for path in added:
        hits = [] if is_fork_path(path) else find_terms(patterns, path)
        if hits:
            file_hits.append((path, hits))
    return line_hits, file_hits


def check_names(reference, precomputed):
    release = reference.rev if reference else None
    problems = []
    upstream_lines = {}

    def upstream_has(path, text):
        if not release:
            return False
        if path not in upstream_lines:
            upstream_lines[path] = file_lines(release, path)
        return text in upstream_lines[path]

    line_hits, file_hits = precomputed
    for path, lineno, text, hits in line_hits:
        if not upstream_has(path, text):
            problems.append(f"{path}:{lineno}: adds {', '.join(hits)}: {text.strip()[:160]}")
    for path, hits in file_hits:
        if not (release and git("cat-file", "-e", f"{release}:{path}", check=False).returncode == 0):
            problems.append(f"{path}: file name contains {', '.join(hits)}")
    return problems


# --- patch files -------------------------------------------------------------

class Patch(NamedTuple):
    titles: list
    branch: str | None
    status: str | None
    dispositions: list
    why: str
    reviews: list
    rationales: list

    @property
    def kind(self):
        return disposition(self.dispositions[0]) if len(self.dispositions) == 1 else None

    @property
    def review_by(self):
        if len(self.reviews) == 1:
            try:
                return iso_date(self.reviews[0])
            except ValueError:
                pass
        return None


def iso_date(value):
    # fromisoformat also accepts compact and ISO week dates on newer Python.
    parsed = date.fromisoformat(value)
    if parsed.isoformat() != value:
        raise ValueError(value)
    return parsed


def parse_patch(text):
    """Retain repeated fields for validation, ignoring examples in code fences."""
    titles, branch, status, dispositions, why, fenced = [], None, None, [], [], False
    reviews, rationales = [], []
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("```"):
            fenced = not fenced
        if not fenced and line.startswith("# "):
            titles.append(line[2:].strip())
            continue
        if not fenced and stripped.startswith("- Review-by:"):
            reviews.append(stripped[len("- Review-by:"):].strip())
            continue
        if not fenced and stripped.startswith("- Why-not-Layer-0:"):
            rationales.append(stripped[len("- Why-not-Layer-0:"):].strip())
            continue
        field = re.match(r"^(?:[-*]\s+)?(Branch|Upstream status|Disposition):(.*)$", stripped) if not fenced else None
        if field and field.group(1) == "Branch" and branch is None:
            branch = field.group(2).strip()
        elif field and field.group(1) == "Upstream status" and status is None:
            status = field.group(2).strip()
        elif field and field.group(1) == "Disposition":
            dispositions.append(field.group(2).strip())
        else:
            why.append(stripped)
    return Patch(titles, branch, status, dispositions, " ".join(" ".join(why).split()), reviews, rationales)


def disposition(value):
    """The disposition a "Disposition:" value names, or None if it names none."""
    m = DISPOSITION_RE.match(value or "")
    return m.group(2) if m and m.group(2) in DISPOSITIONS else None


def patch_file_problems(path, text, *, added_on=None):
    if not PATCH_FILE_RE.match(path):
        return [f"{path}: not a patch file; use {PATCHES_DIR}<slug>.md with a slug of [a-z0-9-]+"]
    patch = parse_patch(text)
    problems = []
    if len(patch.titles) != 1 or not patch.titles[0]:
        problems.append(f"{path}: needs exactly one non-empty '# ' title line, has {len(patch.titles)}")
    if not patch.branch:
        problems.append(f"{path}: needs a non-empty '- Branch:' line")
    if not patch.status:
        problems.append(f"{path}: needs a non-empty '- Upstream status:' line")
    allowed = ", ".join(DISPOSITIONS)
    if len(patch.dispositions) != 1:
        problems.append(f"{path}: needs exactly one '- Disposition: <{' | '.join(DISPOSITIONS)}>' line,"
                        f" has {len(patch.dispositions)}")
    elif not patch.kind:
        problems.append(f"{path}: Disposition {patch.dispositions[0][:60]!r} is not one of {allowed}")
    if added_on or patch.reviews:
        review = patch.review_by
        if not review:
            problems.append(f"{path}: needs exactly one valid '- Review-by: YYYY-MM-DD' line")
        elif added_on:
            days = 30 if patch.kind == "drop-on-upstream" else 90
            if not 0 <= (review - added_on).days <= days:
                problems.append(f"{path}: Review-by must be on or within {days} days after HEAD ({added_on})")
    if added_on or patch.rationales:
        if len(patch.rationales) != 1 or not patch.rationales[0]:
            problems.append(f"{path}: needs exactly one non-empty '- Why-not-Layer-0:' line explaining"
                            " why a plugin, deployment, container, config or existing patch cannot cover it")
    return problems


def show(rev, path):
    return git("show", f"{rev}:{path}").stdout.decode(errors="replace")


def patch_paths(rev):
    return {path for path in tree_entries(rev, PATCHES_DIR)
            if path.endswith(".md") and "/" not in path[len(PATCHES_DIR):]}


class PatchChanges(NamedTuple):
    base_count: int
    head_count: int
    additions: set

    @property
    def above_target(self):
        return self.head_count > PATCH_COUNT_TARGET

    @property
    def grew(self):
        return self.head_count > self.base_count


def check_patches(merge_base, head, changed, intake, patches):
    problems = []
    added_on = None
    if not intake and patches.above_target:
        if patches.grew:
            counts = (f"base_count={patches.base_count}, head_count={patches.head_count},"
                      f" ceiling={PATCH_COUNT_CEILING}, target={PATCH_COUNT_TARGET}")
            print(f"WARN carried patch count increased above target ({counts})")
            if patches.head_count > PATCH_COUNT_CEILING:
                problems.append(f"carried patch ceiling exceeded ({counts}): update an existing logical"
                                f" {PATCHES_DIR}<slug>.md or drop a superseded drop-on-upstream patch"
                                " in the same PR")
        if patches.additions:
            added_on = iso_date(out("show", "-s", "--format=%cs", head))

    if LEGACY_LEDGER in changed and git("cat-file", "-e", f"{head}:{LEGACY_LEDGER}", check=False).returncode == 0:
        problems.append(f"{LEGACY_LEDGER}: the shared ledger is retired; take its deletion and record the change"
                        f" in {PATCHES_DIR}<slug>.md instead (.xlab/README.md, 'Open PR conflicts on PATCHES.md')")
    for path in added_paths(merge_base, head, "AM"):
        if path.startswith(PATCHES_DIR):
            required_from = added_on if path in patches.additions else None
            problems += patch_file_problems(path, show(head, path), added_on=required_from)
    patched = [p for p in changed if not is_fork_path(p)]
    recorded = any(PATCH_FILE_RE.match(p) for p in changed)
    if patched and not recorded and not intake:
        listed = ", ".join(patched[:5]) + (f" and {len(patched) - 5} more" if len(patched) > 5 else "")
        problems.append(f"changes {listed} without recording it: add, update or delete the change's"
                        f" {PATCHES_DIR}<slug>.md")
    return problems


def check_intake_scope(base, head, upstream):
    """Examine only fork commits unique to this intake, never upstream history.

    A merge of upstream and the target may include conflict resolutions.
    Additional product edits must explain a compatibility requirement. Review
    still checks that explanation and the actual merge resolution.
    """
    problems = []
    commits = out("rev-list", "--reverse", head, "--not", base, upstream).splitlines()
    for commit in commits:
        parents = out("show", "-s", "--format=%P", commit).split()
        subject = out("show", "-s", "--format=%s", commit)
        if re.match(r"^(feat|feature)(\([^)]*\))?!?:", subject, re.I):
            problems.append(f"{commit[:12]}: land features separately after the checkpoint passes")
            continue
        if len(parents) > 1:
            if len(parents) == 2 and any(is_ancestor(p, base) or is_ancestor(p, upstream) for p in parents):
                continue
            problems.append(f"{commit[:12]}: unrelated merge on the checkpoint branch")
            continue
        if parents and all(is_fork_path(p) for p in changed_paths(parents[0], commit)):
            continue
        reason = out("show", "-s", "--format=%(trailers:key=Intake-Compatibility,valueonly)", commit)
        if not reason:
            problems.append(f"{commit[:12]}: explain the required fix in an Intake-Compatibility: trailer "
                            "or move this change to a separate PR")
    return problems


def cmd_check(base, head):
    merge_base = out("merge-base", base, head)
    changed = changed_paths(merge_base, head)
    patterns = compile_terms(load_denylist(base, head))

    patched = [p for p in changed if not is_fork_path(p)]
    touched_migrations = any(p.startswith(MIGRATIONS) for p in changed)
    recorded = any(PATCH_FILE_RE.match(p) for p in changed)
    added = added_paths(merge_base, head)
    precomputed_hits = scan_name_hits(merge_base, head, patterns, added) if patched else ([], [])
    has_name_hits = bool(precomputed_hits[0] or precomputed_hits[1])
    # Use the PR diff baseline so parallel changes on BASE cannot skew growth.
    base_paths, head_paths = patch_paths(merge_base), patch_paths(head)
    patches = PatchChanges(len(base_paths), len(head_paths), head_paths.intersection(added))
    # An intake can add a record even without a migration or a name hit.
    check_growth = patches.above_target and (patches.grew or bool(patches.additions))
    # A folded patch record must not switch off intake detection. Also
    # inspect merges that bring in upstream without updating the marker.
    new_merges = out("rev-list", "--merges", "--max-count=1", head, "--not", base)
    needs_upstream = (touched_migrations or has_name_hits or (bool(patched) and not recorded)
                      or ".xlab/upstream-checkpoint.json" in changed or bool(new_merges)
                      or check_growth)

    if needs_upstream:
        fetch_upstream_tags()
        reference = upstream_reference(head)
        intake = reference is not None and not is_ancestor(reference.rev, base)
    else:
        reference = None
        intake = False

    if intake:
        print(f"fork-guard: upstream intake of {reference}; no patch record is required")
    ref_label = reference if needs_upstream else "not needed (no migrations, deny-list hits or unrecorded changes)"
    print(f"fork-guard: {len(changed)} paths changed since {merge_base[:12]}; upstream reference {ref_label}")

    failed = False
    rules = [
        ("migrations", check_migrations(head, reference, changed)),
        ("deployment names", check_names(reference, precomputed_hits)),
        ("patch record", check_patches(merge_base, head, changed, intake, patches)),
    ]
    if intake:
        rules.append(("intake scope", check_intake_scope(base, head, reference.rev)))
    for rule, problems in rules:
        if problems:
            failed = True
            print(f"FAIL {rule}:")
            for problem in problems:
                print(f"  {problem}")
        else:
            print(f"ok   {rule}")
    return 1 if failed else 0


def cmd_report(rev):
    fetch_upstream_tags()
    reference = upstream_reference(rev)
    release = reference.rev if reference else None
    terms = load_denylist(rev)
    patterns = compile_terms(terms)
    excludes = [f":(exclude){d}" for d in FORK_DIRS] + [f":(exclude){f}" for f in FORK_FILES]
    upstream_lines = {}
    args = ["-c", "core.quotePath=false", "grep", "-I", "-n", "-i", "-E", "--null"]
    for term in terms:
        words = [re.sub(r"([.^$*+?()\[\]{}|\\])", r"\\\1", w) for w in term.split()]
        args += ["-e", "[[:space:]._-]+".join(words)]
    result = git(*args, rev, "--", ".", *excludes, check=False)
    if result.returncode not in (0, 1):
        raise GitError(f"git grep: {result.stderr.decode(errors='replace').strip()}")
    count, files = 0, set()
    for raw in result.stdout.decode(errors="replace").splitlines():
        # <rev>:<path>\0<line>\0<text>
        location, lineno, text = (raw.split("\0", 2) + ["", ""])[:3]
        path = location[len(rev) + 1:]
        hits = find_terms(patterns, text)
        if hits and release:
            # Upstream's own words ("a playable video") are not ours to clean.
            if path not in upstream_lines:
                upstream_lines[path] = file_lines(release, path)
            if text in upstream_lines[path]:
                hits = []
        if hits:
            count += 1
            files.add(path)
            print(f"{path}:{lineno}: {', '.join(hits)}: {text.strip()[:160]}")
    name = reference.name if reference else "none"
    print(f"fork-guard report: {count} lines in {len(files)} files at {rev} outside .xlab/, .tekton/ and OWNERS,"
          f" not counting lines upstream {name} has (not blocking)")
    return 0


def cell(text):
    return (text or "").replace("|", "\\|")


def cmd_patches(rev):
    try:
        fetch_upstream_tags()
        reference = upstream_reference(rev)
    except GitError as err:
        print(f"fork-guard: {err}", file=sys.stderr)
        reference = None
    rows = []
    for path in sorted(tree_entries(rev, PATCHES_DIR)):
        if not path.endswith(".md"):
            continue
        patch = parse_patch(show(rev, path))
        title = patch.titles[0] if patch.titles else path[len(PATCHES_DIR):]
        rows.append((title, patch.branch, patch.why, patch.status, "; ".join(patch.dispositions)))
    print("# Carried patches\n")
    if reference and reference.rev.startswith(TAGS_NS):
        tag = reference.name
        print(f"Base: upstream [`{tag}`](https://github.com/paperclipai/paperclip/releases/tag/{tag}).\n")
    elif reference:
        print(f"Base: upstream [`{reference}`](https://github.com/paperclipai/paperclip/commit/{reference.rev}).\n")
    else:
        print("Base: unknown (no upstream commit found in the history).\n")
    print("| Change | Branch | Why we carry it | Upstream status | Disposition |")
    print("| --- | --- | --- | --- | --- |")
    for row in rows:
        print("| " + " | ".join(cell(c) for c in row) + " |")
    print(f"\n{len(rows)} carried patches in {PATCHES_DIR} at {rev}.")
    return 0


def cmd_stats(argv):
    parser = argparse.ArgumentParser(prog="fork_guard.py stats")
    parser.add_argument("rev", nargs="?", default="HEAD")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--as-of", type=iso_date, default=date.today(), metavar="YYYY-MM-DD")
    args = parser.parse_args(argv)
    paths = patch_paths(args.rev)
    counts = dict.fromkeys((*DISPOSITIONS, "missing"), 0)
    drops, overdue = [], []
    missing = 0
    for path in sorted(paths):
        slug = path[len(PATCHES_DIR):-3]
        patch = parse_patch(show(args.rev, path))
        kind = patch.kind or "missing"
        counts[kind] += 1
        if kind == "drop-on-upstream":
            drops.append(slug)
        review = patch.review_by
        if not review:
            missing += 1
        elif review < args.as_of:
            overdue.append({"slug": slug, "review_by": review.isoformat()})

    if args.json:
        print(json.dumps({
            "rev": args.rev, "carried_patches": len(paths),
            "ceiling": PATCH_COUNT_CEILING, "target": PATCH_COUNT_TARGET,
            "by_disposition": counts, "drop_on_upstream_files": sorted(drops),
            "missing_review_by_count": missing, "overdue_review_by": overdue,
        }))
    else:
        print(f"{args.rev}: {len(paths)} carried patches (ceiling {PATCH_COUNT_CEILING}, target {PATCH_COUNT_TARGET})")
        for kind, count in counts.items():
            print(f"  {kind}: {count}")
        print("drop-on-upstream files:", ", ".join(sorted(drops)) or "none")
        print(f"Missing Review-by: {missing}")
        print(f"Overdue as of {args.as_of}: {len(overdue)}")
        for item in overdue:
            print(f"  {item['slug']} ({item['review_by']})")
    return 0


def main(argv):
    try:
        if argv and argv[0] == "stats":
            return cmd_stats(argv[1:])
        if len(argv) in (2, 3) and argv[0] == "check":
            return cmd_check(argv[1], argv[2] if len(argv) == 3 else "HEAD")
        if len(argv) in (1, 2) and argv[0] == "report":
            return cmd_report(argv[1] if len(argv) == 2 else "HEAD")
        if len(argv) in (1, 2) and argv[0] == "patches":
            return cmd_patches(argv[1] if len(argv) == 2 else "HEAD")
    except GitError as err:
        print(f"fork-guard: {err}", file=sys.stderr)
        return 2
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

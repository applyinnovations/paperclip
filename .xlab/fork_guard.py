#!/usr/bin/env python3
"""Keep the fork's carried patches generic: the fork-guard pull request check.

    fork_guard.py check BASE [HEAD]   fail a pull request that breaks a rule
    fork_guard.py report [--check] [--max-hits N] [REV]
                                      list the deny-list matches in the tree at
                                      REV (default HEAD) that its upstream
                                      reference does not have; fails with
                                      --check (against .xlab/fork-guard-baseline.txt)
                                      or --max-hits N, never fails otherwise
    fork_guard.py patches [REV]       print the carried-patch table built from
                                      .xlab/patches/ at REV (default HEAD) and
                                      the upstream commit it is based on;
                                      never fails on content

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
  3. full-tree deployment names: when .xlab/fork-guard-baseline.txt exists in
     BASE (or HEAD if BASE predates it), HEAD contains any non-upstream line or
     file path outside .xlab/, .tekton/ and OWNERS matching the deny-list that
     is not allowed by BASE's baseline.
  4. patch record: changes anything outside .xlab/, .tekton/ and OWNERS
     without adding, editing or deleting a .xlab/patches/<slug>.md. Not
     applied to an upstream intake, whose upstream reference BASE does not
     contain yet. Always: every added or edited file under .xlab/patches/
     must be <slug>.md with slug [a-z0-9-]+, one "# " title, non-empty
     "Branch:" and "Upstream status:" lines and exactly one "Disposition:"
     line whose value is one of DISPOSITIONS (optionally in backticks,
     optionally followed by a rationale), and the retired shared ledger
     .xlab/PATCHES.md must not come back. Patch files are read with git show,
     as data; nothing in them is executed.

Upstream's release tags and master are fetched from FORK_GUARD_UPSTREAM_URL
(default upstream on GitHub) into refs/fork-guard/upstream-tags/ and
MASTER_REF unless FORK_GUARD_NO_FETCH=1. The deny-list and baseline are read
from BASE (falling back to HEAD when BASE predates them; any new deny-list
terms added in HEAD are unioned in). Stdlib only. Exit status: 0 pass, 1
violations, 2 usage or git errors.
"""

import codecs
from collections import Counter
import os
import re
import subprocess
import sys

UPSTREAM_URL = "https://github.com/paperclipai/paperclip.git"
TAGS_NS = "refs/fork-guard/upstream-tags/"
MASTER_REF = "refs/fork-guard/upstream-master"
RELEASE_RE = re.compile(r"^v(\d+)\.(\d+)\.(\d+)$")
MIGRATIONS = "packages/db/src/migrations/"
FORK_DIRS = (".xlab/", ".tekton/")
FORK_FILES = ("OWNERS",)
PATCHES_DIR = ".xlab/patches/"
PATCH_FILE_RE = re.compile(r"^\.xlab/patches/([a-z0-9-]+)\.md$")
LEGACY_LEDGER = ".xlab/PATCHES.md"
# paperclip-bootstrap docs/FORK.md: what happens to a carried patch.
DISPOSITIONS = ("drop-on-upstream", "upstream-pr", "decouple-plugin", "keep-minimal")
DISPOSITION_RE = re.compile(r"^(`?)([a-z-]+)\1(?:\s.*)?$")
DENYLIST = ".xlab/fork-guard-denylist.txt"
BASELINE = ".xlab/fork-guard-baseline.txt"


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


def load_denylist_for_check(base, head):
    """Target branch deny-list plus any new terms added in HEAD.

    Reading BASE first prevents a PR from loosening the list it is checked
    against; unioning HEAD ensures adding a new deny-list term checks the
    tree against that term immediately.
    """
    terms = load_denylist(base, head)
    result = git("show", f"{head}:{DENYLIST}", check=False)
    if result.returncode == 0:
        seen = {t.lower() for t in terms}
        for term in parse_denylist(result.stdout.decode(errors="replace")):
            if term.lower() not in seen:
                terms.append(term)
                seen.add(term.lower())
    return terms


def parse_baseline(text, source=BASELINE):
    """Return (Counter[(path, trimmed_line)], set[path]) from a baseline file."""
    line_counts = Counter()
    allowed_paths = set()
    for lineno, raw in enumerate(text.splitlines(), 1):
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("line "):
            rest = stripped[len("line "):]
            if ": " not in rest:
                raise GitError(f"{source}:{lineno}: invalid baseline line entry; expected 'line <path>: <text>'")
            path, text_entry = rest.split(": ", 1)
            path = path.strip()
            text_entry = text_entry.strip()
            if not path or not text_entry:
                raise GitError(f"{source}:{lineno}: baseline line entry needs non-empty path and text")
            line_counts[(path, text_entry)] += 1
        elif stripped.startswith("path "):
            path = stripped[len("path "):].strip()
            if not path:
                raise GitError(f"{source}:{lineno}: baseline path entry needs a non-empty path")
            allowed_paths.add(path)
        else:
            raise GitError(f"{source}:{lineno}: invalid baseline entry; expected 'line <path>: <text>' or 'path <path>'")
    return line_counts, allowed_paths


def load_baseline(*refs):
    """Return parsed baseline from the first ref containing BASELINE, or None."""
    for ref in refs:
        result = git("show", f"{ref}:{BASELINE}", check=False)
        if result.returncode == 0:
            return parse_baseline(result.stdout.decode(errors="replace"), source=f"{ref}:{BASELINE}")
    return None


def baseline_problems_in(rev):
    """Return syntax error messages if rev contains a malformed BASELINE file."""
    result = git("show", f"{rev}:{BASELINE}", check=False)
    if result.returncode != 0:
        return []
    try:
        parse_baseline(result.stdout.decode(errors="replace"), source=BASELINE)
    except GitError as err:
        return [str(err)]
    return []


def is_shallow():
    result = git("rev-parse", "--is-shallow-repository", check=False)
    return result.returncode == 0 and result.stdout.decode(errors="replace").strip() == "true"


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


def scan_name_hits(merge_base, head, patterns):
    """Return (line_hits, file_hits) matching deny-list terms outside fork dirs."""
    line_hits = []
    for path, lineno, text in added_lines(merge_base, head):
        hits = find_terms(patterns, text)
        if hits:
            line_hits.append((path, lineno, text, hits))
    file_hits = []
    for path in added_paths(merge_base, head):
        hits = [] if is_fork_path(path) else find_terms(patterns, path)
        if hits:
            file_hits.append((path, hits))
    return line_hits, file_hits


def check_names(merge_base, head, reference, patterns, precomputed=None):
    release = reference.rev if reference else None
    problems = []
    upstream_lines = {}

    def upstream_has(path, text):
        if not release:
            return False
        if path not in upstream_lines:
            upstream_lines[path] = file_lines(release, path)
        return text in upstream_lines[path]

    line_hits, file_hits = precomputed if precomputed is not None else scan_name_hits(merge_base, head, patterns)
    for path, lineno, text, hits in line_hits:
        if not upstream_has(path, text):
            problems.append(f"{path}:{lineno}: adds {', '.join(hits)}: {text.strip()[:160]}")
    for path, hits in file_hits:
        if not (release and git("cat-file", "-e", f"{release}:{path}", check=False).returncode == 0):
            problems.append(f"{path}: file name contains {', '.join(hits)}")
    return problems


# --- patch files -------------------------------------------------------------

def parse_patch(text):
    """(titles, branch, upstream status, dispositions, why) from a patch file, leniently.

    titles holds every "# " line outside code fences, and dispositions every
    "Disposition:" value; a valid file has one of each.
    """
    titles, branch, status, dispositions, why, fenced = [], None, None, [], [], False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("```"):
            fenced = not fenced
        if not fenced and line.startswith("# "):
            titles.append(line[2:].strip())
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
    return titles, branch, status, dispositions, " ".join(" ".join(why).split())


def disposition(value):
    """The disposition a "Disposition:" value names, or None if it names none."""
    m = DISPOSITION_RE.match(value or "")
    return m.group(2) if m and m.group(2) in DISPOSITIONS else None


def patch_file_problems(path, text):
    if not PATCH_FILE_RE.match(path):
        return [f"{path}: not a patch file; use {PATCHES_DIR}<slug>.md with a slug of [a-z0-9-]+"]
    titles, branch, status, dispositions, _ = parse_patch(text)
    problems = []
    if len(titles) != 1 or not titles[0]:
        problems.append(f"{path}: needs exactly one non-empty '# ' title line, has {len(titles)}")
    if not branch:
        problems.append(f"{path}: needs a non-empty '- Branch:' line")
    if not status:
        problems.append(f"{path}: needs a non-empty '- Upstream status:' line")
    allowed = ", ".join(DISPOSITIONS)
    if len(dispositions) != 1:
        problems.append(f"{path}: needs exactly one '- Disposition: <{' | '.join(DISPOSITIONS)}>' line,"
                        f" has {len(dispositions)}")
    elif not disposition(dispositions[0]):
        problems.append(f"{path}: Disposition {dispositions[0][:60]!r} is not one of {allowed}")
    return problems


def show(rev, path):
    return git("show", f"{rev}:{path}").stdout.decode(errors="replace")


def check_patches(merge_base, head, changed, intake):
    problems = []
    if LEGACY_LEDGER in changed and git("cat-file", "-e", f"{head}:{LEGACY_LEDGER}", check=False).returncode == 0:
        problems.append(f"{LEGACY_LEDGER}: the shared ledger is retired; take its deletion and record the change"
                        f" in {PATCHES_DIR}<slug>.md instead (.xlab/README.md, 'Open PR conflicts on PATCHES.md')")
    for path in added_paths(merge_base, head, "AM"):
        if path.startswith(PATCHES_DIR):
            problems += patch_file_problems(path, show(head, path))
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


def scan_tree_raw(rev, terms, patterns):
    """Return (line_hits, file_hits) matching deny-list terms across rev's tree outside fork dirs."""
    if not terms:
        return [], []
    excludes = [f":(exclude){d}" for d in FORK_DIRS] + [f":(exclude){f}" for f in FORK_FILES]
    args = ["-c", "core.quotePath=false", "grep", "-I", "-n", "-i", "-E", "--null"]
    for term in terms:
        words = [re.sub(r"([.^$*+?()\[\]{}|\\])", r"\\\1", w) for w in term.split()]
        args += ["-e", "[[:space:]._-]+".join(words)]
    result = git(*args, rev, "--", ".", *excludes, check=False)
    if result.returncode not in (0, 1):
        raise GitError(f"git grep: {result.stderr.decode(errors='replace').strip()}")
    line_hits = []
    for raw in result.stdout.decode(errors="replace").splitlines():
        # <rev>:<path>\0<line>\0<text>
        location, lineno, text = (raw.split("\0", 2) + ["", ""])[:3]
        path = location[len(rev) + 1:]
        hits = find_terms(patterns, text)
        if hits:
            line_hits.append((path, lineno, text, hits))

    tree_raw = git("-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", "-z", rev).stdout
    file_hits = []
    for path in tree_raw.decode(errors="surrogateescape").split("\0"):
        if not path or is_fork_path(path):
            continue
        hits = find_terms(patterns, path)
        if hits:
            file_hits.append((path, hits))
    return line_hits, file_hits


def filter_tree_hits_by_rev(raw_line_hits, raw_file_hits, ref_rev):
    """Drop line and file-path hits that ref_rev already contains identically."""
    if not ref_rev:
        return list(raw_line_hits), list(raw_file_hits)
    ref_lines = {}
    line_hits = []
    for path, lineno, text, hits in raw_line_hits:
        if path not in ref_lines:
            ref_lines[path] = file_lines(ref_rev, path)
        if text not in ref_lines[path]:
            line_hits.append((path, lineno, text, hits))
    file_hits = []
    for path, hits in raw_file_hits:
        if git("cat-file", "-e", f"{ref_rev}:{path}", check=False).returncode != 0:
            file_hits.append((path, hits))
    return line_hits, file_hits


def apply_baseline(line_hits, file_hits, baseline):
    """Return (unbaselined_line_hits, unbaselined_file_hits) after applying baseline."""
    line_budget = Counter(baseline[0])
    allowed_paths = baseline[1]
    remaining_lines = []
    for path, lineno, text, hits in line_hits:
        key = (path, text.strip())
        if line_budget[key] > 0:
            line_budget[key] -= 1
        else:
            remaining_lines.append((path, lineno, text, hits))
    remaining_files = [(path, hits) for path, hits in file_hits if path not in allowed_paths]
    return remaining_lines, remaining_files


def format_tree_problems(line_hits, file_hits):
    problems = [f"{path}:{lineno}: {', '.join(hits)}: {text.strip()[:160]}" for path, lineno, text, hits in line_hits]
    problems += [f"{path}: file name contains {', '.join(hits)}" for path, hits in file_hits]
    return problems


def cmd_check(base, head):
    merge_base = out("merge-base", base, head)
    changed = changed_paths(merge_base, head)
    terms = load_denylist_for_check(base, head)
    patterns = compile_terms(terms)
    head_baseline_problems = baseline_problems_in(head)
    baseline = load_baseline(base)
    if baseline is None and not head_baseline_problems:
        baseline = load_baseline(head)

    patched = [p for p in changed if not is_fork_path(p)]
    touched_migrations = any(p.startswith(MIGRATIONS) for p in changed)
    recorded = any(PATCH_FILE_RE.match(p) for p in changed)
    precomputed_hits = scan_name_hits(merge_base, head, patterns) if patched else ([], [])
    has_name_hits = bool(precomputed_hits[0] or precomputed_hits[1])

    raw_tree_hits = scan_tree_raw(head, terms, patterns) if baseline is not None else ([], [])
    unbaselined_raw_tree = apply_baseline(*raw_tree_hits, baseline) if baseline is not None else ([], [])
    has_tree_hits = bool(unbaselined_raw_tree[0] or unbaselined_raw_tree[1])

    # A folded patch record must not switch off intake detection. Also
    # inspect merges that bring in upstream without updating the marker.
    new_merges = out("rev-list", "--merges", "--max-count=1", head, "--not", base)
    needs_upstream = (touched_migrations or has_name_hits or has_tree_hits or (bool(patched) and not recorded)
                      or ".xlab/upstream-checkpoint.json" in changed or bool(new_merges))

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

    tree_problems = list(head_baseline_problems)
    if baseline is not None:
        if reference is None and is_shallow():
            print("fork-guard: shallow checkout has no reachable upstream reference; checking only full-tree hits not in merge base")
            filtered_tree = filter_tree_hits_by_rev(*raw_tree_hits, merge_base)
        else:
            filtered_tree = filter_tree_hits_by_rev(*raw_tree_hits, reference.rev if reference else None)
        unbaselined_tree = apply_baseline(*filtered_tree, baseline)
        tree_problems += format_tree_problems(*unbaselined_tree)

    failed = False
    rules = [
        ("migrations", check_migrations(head, reference, changed)),
        ("deployment names", check_names(merge_base, head, reference, patterns, precomputed=precomputed_hits)),
    ]
    if baseline is not None or head_baseline_problems:
        rules.append(("full-tree deployment names", tree_problems))
    rules.append(("patch record", check_patches(merge_base, head, changed, intake)))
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


def cmd_report(rev, check_mode=False, max_hits=None):
    fetch_upstream_tags()
    reference = upstream_reference(rev)
    release = reference.rev if reference else None
    terms = load_denylist(rev)
    patterns = compile_terms(terms)
    raw_line_hits, raw_file_hits = scan_tree_raw(rev, terms, patterns)
    line_hits, file_hits = filter_tree_hits_by_rev(raw_line_hits, raw_file_hits, release)
    files = {path for path, _, _, _ in line_hits} | {path for path, _ in file_hits}
    for path, lineno, text, hits in line_hits:
        print(f"{path}:{lineno}: {', '.join(hits)}: {text.strip()[:160]}")
    for path, hits in file_hits:
        print(f"{path}: file name contains {', '.join(hits)}")
    name = reference.name if reference else "none"
    total_hits = len(line_hits) + len(file_hits)
    path_note = f" and {len(file_hits)} file names" if file_hits else ""

    if not check_mode and max_hits is None:
        print(f"fork-guard report: {len(line_hits)} lines{path_note} in {len(files)} files at {rev} outside .xlab/, .tekton/ and OWNERS,"
              f" not counting lines upstream {name} has (not blocking)")
        return 0

    if reference is None and is_shallow():
        print("fork-guard report: note: repository is shallow and no upstream reference was found in history", file=sys.stderr)

    failed = False
    status_parts = []
    if check_mode:
        baseline = load_baseline(rev)
        if baseline is None:
            baseline = (Counter(), set())
        unbaselined_lines, unbaselined_files = apply_baseline(line_hits, file_hits, baseline)
        unbaselined_total = len(unbaselined_lines) + len(unbaselined_files)
        if unbaselined_total > 0:
            failed = True
            status_parts.append(f"{unbaselined_total} unbaselined")
        else:
            status_parts.append("within baseline")
    if max_hits is not None:
        if total_hits > max_hits:
            failed = True
            status_parts.append(f"{total_hits} > max-hits {max_hits}")
        else:
            status_parts.append(f"{total_hits} <= max-hits {max_hits}")
    verdict = "FAIL: " + ", ".join(status_parts) if failed else "ok: " + ", ".join(status_parts)
    print(f"fork-guard report: {len(line_hits)} lines{path_note} in {len(files)} files at {rev} outside .xlab/, .tekton/ and OWNERS,"
          f" not counting lines upstream {name} has ({verdict})")
    return 1 if failed else 0


def parse_report_args(args):
    check_mode = False
    max_hits = None
    rev = None
    i = 0
    while i < len(args):
        arg = args[i]
        if arg == "--check":
            check_mode = True
            i += 1
        elif arg == "--max-hits":
            if i + 1 >= len(args):
                return None
            try:
                max_hits = int(args[i + 1])
            except ValueError:
                return None
            if max_hits < 0:
                return None
            i += 2
        elif arg.startswith("--max-hits="):
            try:
                max_hits = int(arg.split("=", 1)[1])
            except ValueError:
                return None
            if max_hits < 0:
                return None
            i += 1
        elif arg.startswith("-"):
            return None
        elif rev is None:
            rev = arg
            i += 1
        else:
            return None
    return (rev or "HEAD", check_mode, max_hits)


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
        titles, branch, status, dispositions, why = parse_patch(show(rev, path))
        title = titles[0] if titles else path[len(PATCHES_DIR):]
        rows.append((title, branch, why, status, "; ".join(dispositions)))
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


def main(argv):
    try:
        if len(argv) in (2, 3) and argv[0] == "check":
            return cmd_check(argv[1], argv[2] if len(argv) == 3 else "HEAD")
        if len(argv) >= 1 and argv[0] == "report":
            parsed = parse_report_args(argv[1:])
            if parsed is not None:
                return cmd_report(*parsed)
        if len(argv) in (1, 2) and argv[0] == "patches":
            return cmd_patches(argv[1] if len(argv) == 2 else "HEAD")
    except GitError as err:
        print(f"fork-guard: {err}", file=sys.stderr)
        return 2
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

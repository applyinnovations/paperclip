#!/usr/bin/env python3
"""Plan the weekly upstream checkpoint intake: pick the commit, trial-merge it
into xlab and write the factual intake report.

Plan half of .tekton/upstream-intake.yaml, run by upstream-intake.sh (in the
sandboxed plan task, with no credentials) after it has fetched origin/xlab,
origin/intake/* and upstream/master. Its GitHub API facts come from
LOOKUP_FILE (intake_lookup.py). Stdlib only.

    intake_plan.py OUT_DIR LOOKUP_FILE

The checkpoint is, in order: the UPSTREAM_REF pin (the run's webhook
parameter); the .xlab/upstream-pin.txt pin while xlab does not contain it;
otherwise the newest green commit on upstream master. A pin must be on
upstream master and green too. When xlab already contains the checkpoint, or a
fork pull request already proposes it (its head contains it, including after
the Engineer's resolution commits), it plans nothing.

Otherwise it writes to OUT_DIR:

  branch                   intake/checkpoint-YYYYMMDD (Brisbane date; with
                           -<short sha> when that name is taken by another
                           commit)
  sha                      the checkpoint commit
  labels                   upstream, plus needs-review: <reason> per finding
  upstream-checkpoint.json the checkpoint record for .xlab/
  body.md                  the factual intake report, the pull request body

The report collects facts for the Dependency Manager's intake brief: it never
decides how to resolve a conflict, whether to keep or drop a patch, or a
patch's disposition. Those are the Engineer's (paperclip-bootstrap
docs/FORK.md).
"""

import datetime
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile

UPSTREAM = os.environ.get("UPSTREAM", "paperclipai/paperclip")
BASE = os.environ.get("BASE_BRANCH", "xlab")
BRANCH_PREFIX = "intake/checkpoint-"
SHA_RE = re.compile(r"[0-9a-f]{40}")
# Conservative: anything that can change the database schema or data counts.
# When in doubt a path belongs here; a false positive only means a review.
MIGRATION_RE = re.compile(r"(^|/)(migrations?|schema)(/|$)|\.sql$|migrat|drizzle|^packages/db/")
# The fork's CI: PaC runs .tekton/ from xlab (the default branch), and its
# pipelines run .xlab/ and hold the intake's credentials. An upstream change
# to either must never reach xlab without a person reading it.
CI_RE = re.compile(r"^(\.tekton|\.xlab)/")
PATCH_RE = re.compile(r"^\.xlab/patches/[a-z0-9-]+\.md$")
FORK_PATH_RE = re.compile(r"^(\.xlab/|\.tekton/|OWNERS$)")
# A record's Branch: line links its PR: [#123](...) or .../paperclip/pull/123.
PR_LINK_RE = re.compile(r"(?:#|/pull/)(\d+)\b")
MERGE_PR_RE = re.compile(r"^Merge pull request #(\d+) ")
# The checkpoint record's migrations: the migrations and the schema they come from.
RECORD_MIGRATION_RE = re.compile(r"^packages/db/src/(migrations|schema)/")
BRISBANE = datetime.timezone(datetime.timedelta(hours=10), "AEST")
# The report is the pull request body (intake_pr.py's BODY_LIMIT is 60000):
# the commit list, last, fills what is left and links the full compare.
BODY_BUDGET = 58000
MAX_PATHS_LISTED = 100


class PlanError(Exception):
    pass


def git(*args, cwd=None, check=True):
    result = subprocess.run(["git", "-c", "core.quotePath=false", *args], cwd=cwd,
                            capture_output=True, text=True, errors="replace")
    if check and result.returncode != 0:
        raise PlanError(f"git {' '.join(args)}: {result.stderr.strip()}")
    return result


def is_ancestor(a, b):
    return git("merge-base", "--is-ancestor", a, b, check=False).returncode == 0


# --- choosing the checkpoint -------------------------------------------------

def choose(lookup, base_ref, upstream_ref):
    """(target CI summary, source, notes) or (None, None, notes) when there is nothing to take."""
    notes = []
    pin = lookup.get("pin")
    target, source = None, None
    if pin:
        if pin["source"] != "UPSTREAM_REF" and git("cat-file", "-e", f"{pin['sha']}^{{commit}}",
                                                   check=False).returncode == 0 \
                and is_ancestor(pin["sha"], base_ref):
            notes.append(f"`{pin['source']}` pins `{pin['sha']}`, which `{BASE}` already contains; it is"
                         f" ignored. Remove it so it cannot hold back a later checkpoint.")
        else:
            target, source = pin, pin["source"]
    if target is None:
        target, source = lookup.get("green"), "weekly"
        if target is None:
            raise PlanError(f"no green commit among the newest {len(lookup.get('passed', []))} on upstream master")
    sha = target["sha"]
    if not SHA_RE.fullmatch(sha or ""):
        raise PlanError(f"unexpected checkpoint sha {sha!r}")
    if git("cat-file", "-e", f"{sha}^{{commit}}", check=False).returncode != 0 or not is_ancestor(sha, upstream_ref):
        raise PlanError(f"{source}: {sha} is not a commit on upstream master")
    if not target.get("green"):
        raise PlanError(f"{source}: upstream CI on {sha} is not green ({target.get('reason')})")
    return target, source, notes


def proposes(pull, sha):
    """Whether an intake pull request already carries sha.

    Its head starts at the checkpoint, then gains the Engineer's resolution and
    checkpoint-record commits, so compare ancestry, not just the head SHA: with
    the head commit when it is here (upstream-intake.sh fetches
    origin/intake/*), else with the branch as fetched.
    """
    if pull.get("sha") == sha:
        return True
    heads = [pull.get("sha"), f"refs/remotes/origin/{pull.get('branch')}"]
    return any(head and git("rev-parse", "--verify", "--quiet", f"{head}^{{commit}}", check=False).returncode == 0
               and is_ancestor(sha, head) for head in heads)


def branch_name(sha, pulls, existing_branches, today):
    name = f"{BRANCH_PREFIX}{today:%Y%m%d}"
    taken = {p["branch"]: p["sha"] for p in pulls}
    taken.update(existing_branches)
    if taken.get(name, sha) != sha:
        name = f"{name}-{sha[:7]}"
    return name


def remote_intake_branches():
    raw = git("for-each-ref", "--format=%(refname:strip=3) %(objectname)", "refs/remotes/origin/intake/").stdout
    return {name: sha for name, sha in (line.split() for line in raw.splitlines() if line)}


# --- facts ---------------------------------------------------------------------

def changed(merge_base, target):
    """[(status, path)] the merge brings from upstream."""
    raw = git("diff", "--name-status", "--no-renames", "-z", merge_base, target).stdout
    fields = [f for f in raw.split("\0") if f]
    return list(zip(fields[0::2], fields[1::2]))


def commit_list(merge_base, target):
    log = git("log", "--no-merges", "--format=%h%x09%s", f"{merge_base}..{target}").stdout
    return [line.split("\t", 1) for line in log.splitlines() if line]


def patch_records(base_ref, upstream_ref):
    """{path: [records]} for upstream paths that fork PRs recording a patch changed.

    Walks xlab's first-parent history (each commit is a merged PR, or a direct
    commit) and maps every non-fork path a commit changed to the patch records
    on xlab that belong to it: those the commit adds or edits, and those whose
    Branch: line links the PR the commit merges ("Merge pull request #n").
    """
    existing = [p for p in git("ls-tree", "-r", "--name-only", base_ref, "--", ".xlab/patches/").stdout.splitlines()
                if PATCH_RE.match(p)]
    by_pr = {}
    for path in existing:
        text = git("show", f"{base_ref}:{path}").stdout
        branch = next((line for line in text.splitlines() if re.match(r"^(?:[-*]\s+)?Branch:", line.strip())), "")
        for number in PR_LINK_RE.findall(branch):
            by_pr.setdefault(number, set()).add(path)
    existing = set(existing)
    log = git("log", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--name-only",
              "--format=%x00%s", base_ref, f"^{upstream_ref}").stdout
    owners = {}
    for chunk in log.split("\0"):
        lines = chunk.splitlines()
        if not lines:
            continue
        subject, paths = lines[0], [p for p in lines[1:] if p]
        records = {p for p in paths if PATCH_RE.match(p) and p in existing}
        merged = MERGE_PR_RE.match(subject)
        if merged:
            records |= by_pr.get(merged.group(1), set())
        if not records:
            continue
        for path in paths:
            if not FORK_PATH_RE.match(path):
                owners.setdefault(path, set()).update(records)
    return {path: sorted(records) for path, records in owners.items()}


def trial_merge(base_ref, target):
    """{conflicted path: conflict hunks} for merging target into base_ref."""
    scratch = tempfile.mkdtemp(prefix="intake-merge-")
    try:
        git("worktree", "add", "--quiet", "--detach", scratch, base_ref)
        merge = git("-c", "user.name=intake", "-c", "user.email=intake@xlab.invalid", "merge", "--no-commit",
                    "--no-ff", "--quiet", target, cwd=scratch, check=False)
        if merge.returncode == 0:
            return {}
        paths = git("diff", "--name-only", "--diff-filter=U", "-z", cwd=scratch).stdout.split("\0")
        conflicts = {}
        for path in filter(None, paths):
            try:
                text = (pathlib.Path(scratch) / path).read_text(errors="replace")
                conflicts[path] = sum(1 for line in text.splitlines() if line.startswith("<<<<<<< "))
            except (FileNotFoundError, IsADirectoryError):
                conflicts[path] = 0  # modify/delete: no markers
        # A merge that failed without leaving conflicted files did not run
        # (missing objects, a git error): fail rather than report "no conflicts".
        if not conflicts:
            raise PlanError(f"trial merge of {target} into {base_ref} failed without conflicts:\n"
                            f"{merge.stdout}{merge.stderr}")
        return conflicts
    finally:
        git("worktree", "remove", "--force", scratch, check=False)


def dump_record(record):
    """The checkpoint record as JSON, one migration per line."""
    body = {k: v for k, v in record.items() if k != "migrations"}
    text = json.dumps(body, indent=2)[:-2]
    items = ",\n".join(f"    {json.dumps(m)}" for m in record["migrations"])
    return f'{text},\n  "migrations": [' + (f"\n{items}\n  ]" if items else "]") + "\n}\n"


def fenced(lines):
    return ["```", *lines, "```"]


def limited(items, limit, render):
    lines = [render(item) for item in items[:limit]]
    if len(items) > limit:
        lines.append(f"... and {len(items) - limit} more")
    return lines


def report(facts):
    sha, up = facts["sha"], f"https://github.com/{UPSTREAM}"
    ci = facts["ci"]
    record = facts["record"]
    out = [
        f"# Upstream checkpoint `{sha[:12]}` into `{BASE}`",
        "",
        "Factual intake report from the upstream-intake pipeline, for the Dependency Manager's intake brief."
        " It makes no decisions: conflict resolution, drop-vs-keep and each patch's disposition are the"
        " Engineer's (paperclip-bootstrap `docs/FORK.md`).",
        "",
        "| | |",
        "| --- | --- |",
        f"| Upstream commit | [`{sha}`]({up}/commit/{sha}) ({facts['commit_date']}) |",
        f"| Source | {facts['source']} |",
        f"| Previous (merge base with `{BASE}`) | [`{facts['merge_base'][:12]}`]({up}/commit/{facts['merge_base']}) |",
        f"| Commits | {record['commitCount']} ([compare]({up}/compare/{facts['merge_base']}...{sha})) |",
        f"| Database migrations and schema | {len(record['migrations'])} |",
        f"| Merge conflicts | {len(facts['conflicts'])} files |",
        f"| Fork CI paths changed upstream | {len(facts['ci_changes'])} |",
        "",
    ]
    for note in facts["notes"]:
        out += [f"> {note}", ""]

    out += ["## Upstream CI", ""]
    runs = ", ".join(f"{n} {k}" for k, n in ci["checkRuns"]["conclusions"].items())
    out.append(f"Green: {ci['checkRuns']['total']} check runs ({runs}); {ci['statuses']['total']} commit statuses.")
    if facts["passed"]:
        out += ["", f"Newer upstream master commits not green ({len(facts['passed'])}):", ""]
        out += limited(facts["passed"], 20, lambda p: f"- `{p['sha'][:12]}`: {p['reason']}")
    out.append("")

    out += ["## Database migrations", ""]
    if record["migrations"]:
        out += [f"**Yes**, {len(record['migrations'])} paths under `packages/db/src/migrations/` and"
                " `packages/db/src/schema/`. The promotion pipeline rehearses them on `paperclip-staging`, and"
                " the deployment needs `migration-approval`.", ""]
        out += fenced(limited(record["migrations"], MAX_PATHS_LISTED, lambda m: f"{m['status']}\t{m['path']}"))
    else:
        out.append("None under `packages/db/src/migrations/` or `packages/db/src/schema/`.")
    out.append("")
    if facts["db_paths"]:
        out += [f"Other paths the broad database rule matches ({len(facts['db_paths'])}; rule:"
                f" `{MIGRATION_RE.pattern}`):", ""]
        out += fenced(limited(facts["db_paths"], 30, lambda d: f"{d[0]}\t{d[1]}"))
        out.append("")

    if facts["ci_changes"]:
        out += ["## Fork CI paths changed upstream", "",
                "Upstream adds or changes files under `.tekton/` or `.xlab/`, which run in our CI with its"
                " credentials.", ""]
        out += fenced(limited(facts["ci_changes"], MAX_PATHS_LISTED, str))
        out.append("")

    out += ["## Merge conflict map", ""]
    if facts["conflicts"]:
        out += ["| Path | Conflict hunks | Patch records that changed it |", "| --- | --- | --- |"]
        out += limited(sorted(facts["conflicts"].items()), MAX_PATHS_LISTED,
                       lambda c: f"| `{c[0]}` | {c[1] or 'modify/delete'} | "
                                 f"{', '.join(f'`{r}`' for r in facts['owners'].get(c[0], [])) or '-'} |")
    else:
        out.append(f"The trial merge into `{BASE}` has no conflicts.")
    out.append("")

    out += ["## Carried patches the range touches", ""]
    overlap = facts["overlap"]
    if overlap:
        out += ["Upstream paths in this range that a carried patch's PR also changed.", "",
                "| Patch record | Upstream paths in range |", "| --- | --- |"]
        out += limited(sorted(overlap.items()), MAX_PATHS_LISTED,
                       lambda o: f"| `{o[0]}` | " + ", ".join(f"`{p}`" for p in o[1][:10])
                                 + (f" and {len(o[1]) - 10} more" if len(o[1]) > 10 else "") + " |")
    else:
        out.append("None.")
    out.append("")

    out += ["## Checkpoint record", "",
            "The Engineer commits this as `.xlab/upstream-checkpoint.json` in the checkpoint PR.", ""]
    out += ["```json", dump_record(record).rstrip("\n"), "```", ""]

    out += ["## Next", "",
            "The Dependency Manager writes the intake brief and hands it to the Engineer, who makes every"
            " decision and lands this as one merge commit. It ships through the one promotion pipeline:"
            " `test-full` on the exact `xlab` commit, the `paperclip-staging` rehearsal when there are"
            " migrations, `xlab-containers`, then `deployments`. This PR is never auto-merged.", ""]

    out += [f"## Commits ({len(facts['commits'])}, no merges)", ""]
    size = sum(len(line) + 1 for line in out)
    for number, (short, subject) in enumerate(facts["commits"]):
        line = f"- [`{short}`]({up}/commit/{short}) {subject}"
        if size + len(line) + 200 > BODY_BUDGET:
            out.append(f"... and {len(facts['commits']) - number} more: [compare]"
                       f"({up}/compare/{facts['merge_base']}...{sha})")
            break
        out.append(line)
        size += len(line) + 1
    out.append("")
    return "\n".join(out)


def plan(out_dir, lookup, base_ref=f"origin/{BASE}", upstream_ref="upstream/master", now=None):
    now = now or datetime.datetime.now(datetime.timezone.utc)
    for name in ("branch", "sha", "labels", "body.md", "upstream-checkpoint.json"):
        (out_dir / name).unlink(missing_ok=True)

    target, source, notes = choose(lookup, base_ref, upstream_ref)
    sha = target["sha"]
    if is_ancestor(sha, base_ref):
        print(f"{BASE} already contains {sha} ({source})")
        return None
    for pull in lookup.get("pulls", []):
        if proposes(pull, sha):
            print(f"pull request #{pull['number']} ({pull['state']}) already proposes {sha}")
            return None

    merge_base = git("merge-base", base_ref, sha).stdout.strip()
    paths = changed(merge_base, sha)
    migrations = [{"status": s, "path": p} for s, p in paths if RECORD_MIGRATION_RE.match(p)]
    db_paths = [(s, p) for s, p in paths if MIGRATION_RE.search(p) and not RECORD_MIGRATION_RE.match(p)]
    ci_changes = [p for _, p in paths if CI_RE.search(p)]
    conflicts = trial_merge(base_ref, sha)
    owners = patch_records(base_ref, upstream_ref)
    overlap = {}
    for _, path in paths:
        for record_path in owners.get(path, []):
            overlap.setdefault(record_path, []).append(path)
    commits = commit_list(merge_base, sha)

    record = {
        "upstream": UPSTREAM,
        "sha": sha,
        "date": now.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": source,
        "previous": merge_base,
        "commitCount": int(git("rev-list", "--count", f"{merge_base}..{sha}").stdout.strip()),
        "ciChecks": {"green": True, "checkRuns": target["checkRuns"], "statuses": target["statuses"]},
        "migrations": migrations,
    }
    facts = {
        "sha": sha, "source": source, "notes": notes, "ci": target, "merge_base": merge_base,
        "commit_date": git("log", "-1", "--format=%cI", sha).stdout.strip(),
        "passed": lookup.get("passed", []) if source == "weekly" else [],
        "db_paths": db_paths, "ci_changes": ci_changes, "conflicts": conflicts, "owners": owners, "overlap": overlap,
        "commits": commits, "record": record,
    }
    labels = ["upstream"]
    labels += ["needs-review: db-migration"] if migrations or db_paths else []
    labels += ["needs-review: conflict"] if conflicts else []
    labels += ["needs-review: ci-config"] if ci_changes else []

    branch = branch_name(sha, lookup.get("pulls", []), remote_intake_branches(), now.astimezone(BRISBANE))
    (out_dir / "upstream-checkpoint.json").write_text(dump_record(record))
    (out_dir / "body.md").write_text(report(facts))
    (out_dir / "labels").write_text("\n".join(labels) + "\n")
    (out_dir / "sha").write_text(sha + "\n")
    (out_dir / "branch").write_text(branch + "\n")
    print(f"planned {branch} at {sha} ({source}) -> {BASE}: {record['commitCount']} commits,"
          f" {len(migrations)} migration paths, {len(conflicts)} conflicted files")
    return branch


def main(argv):
    if len(argv) != 3:
        sys.exit("usage: intake_plan.py OUT_DIR LOOKUP_FILE")
    out_dir = pathlib.Path(argv[1])
    out_dir.mkdir(parents=True, exist_ok=True)
    lookup = json.loads(pathlib.Path(argv[2]).read_text())
    try:
        plan(out_dir, lookup)
    except PlanError as err:
        sys.exit(f"intake plan: {err}")


if __name__ == "__main__":
    main(sys.argv)

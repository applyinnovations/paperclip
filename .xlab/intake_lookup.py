#!/usr/bin/env python3
"""Read what the upstream intake plan needs from the GitHub API.

Lookup half of the weekly upstream checkpoint intake
(.tekton/upstream-intake.yaml). The lookup task runs it with `python3 -I` from
the trusted checkout with the run's token, so the plan task
(upstream-intake.sh) needs none. Unauthenticated API reads share GitHub's 60
an hour per address, and every CI pod leaves through one address, so the
nightly run 403'd once other jobs used them up (APP-1635). Stdlib only.

    intake_lookup.py OUT_FILE [TOKEN_FILE]

Writes OUT_FILE as JSON:

  green    the newest commit on upstream master whose CI is green (below),
           with its CI summary, or null when none of the newest MAX_COMMITS is
  passed   the newer master commits skipped on the way, each with the reason
  pin      the expedited pin, or null: UPSTREAM_REF (env, the pipeline's
           incoming-webhook parameter) or else the first non-comment line of
           .xlab/upstream-pin.txt beside this script; a full 40-character SHA,
           with its source and its CI summary
  pulls    recent fork pull requests from intake/checkpoint-* branches:
           branch, head sha, state

Green: at least one check run, every check run (latest per name) completed
as success, skipped or neutral and at least one success, and every commit
status (when there are any; every page, and their combined state) success.
Pending, cancelled, failed or timed-out runs are not green: a run that did not
finish verified nothing.

Without TOKEN_FILE it reads anonymously, as upstream-intake.sh does when run
locally.
"""

import json
import os
import pathlib
import re
import sys
import time
import urllib.error
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
FORK = os.environ.get("FORK", "applyinnovations/paperclip")
UPSTREAM = os.environ.get("UPSTREAM", "paperclipai/paperclip")
BASE = "xlab"
PIN_FILE = HERE / "upstream-pin.txt"
BRANCH_PREFIX = "intake/checkpoint-"
SHA_RE = re.compile(r"[0-9a-f]{40}")
GREEN_CONCLUSIONS = {"success", "skipped", "neutral"}
# Upstream master commits to walk back looking for a green one. Most commits
# have runs cancelled by the next push, so green ones are a minority.
MAX_COMMITS = 100
# Wait out a rate limit only while the run can still finish (30 min pipeline).
MAX_RATE_LIMIT_WAIT = 600
ATTEMPTS = 4


class GitHub:
    def __init__(self, token=None, api="https://api.github.com",
                 sleep=time.sleep, now=time.time, urlopen=urllib.request.urlopen):
        self.token, self.api = token, api
        self.sleep, self.now, self.urlopen = sleep, now, urlopen

    def get(self, path):
        headers = {
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        }
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        for attempt in range(1, ATTEMPTS + 1):
            request = urllib.request.Request(self.api + path, headers=headers)
            try:
                with self.urlopen(request, timeout=30) as response:
                    return json.load(response)
            except urllib.error.HTTPError as error:
                with error:
                    wait = self.retry_after(error, attempt)
                    detail = error.read()[:300]
                remaining = error.headers.get("x-ratelimit-remaining")
                if wait is None:
                    sys.exit(f"GET {path}: {error.code} (x-ratelimit-remaining: {remaining}) {detail!r}")
                print(f"GET {path}: {error.code} (x-ratelimit-remaining: {remaining}); "
                      f"retrying in {wait:.0f}s", file=sys.stderr)
            except urllib.error.URLError as error:
                if attempt == ATTEMPTS:
                    sys.exit(f"GET {path}: {error.reason}")
                wait = 2 ** attempt
                print(f"GET {path}: {error.reason}; retrying in {wait}s", file=sys.stderr)
            self.sleep(wait)
        raise AssertionError("unreachable")

    def retry_after(self, error, attempt):
        """Seconds to wait before retrying error, or None to give up."""
        if attempt == ATTEMPTS:
            return None
        headers = error.headers
        if error.code in (403, 429):
            if headers.get("retry-after", "").isdigit():
                wait = int(headers["retry-after"])
            elif headers.get("x-ratelimit-remaining") == "0" and headers.get("x-ratelimit-reset", "").isdigit():
                wait = int(headers["x-ratelimit-reset"]) - self.now() + 1
            else:
                return None  # a real permission error
            return max(wait, 1) if wait <= MAX_RATE_LIMIT_WAIT else None
        if error.code >= 500:
            return 2 ** attempt
        return None


def ci_summary(github, sha):
    """Upstream CI on sha: counts per outcome, what is not green, and a verdict."""
    runs, page = [], 1
    while True:
        batch = github.get(f"/repos/{UPSTREAM}/commits/{sha}/check-runs"
                           f"?filter=latest&per_page=100&page={page}")["check_runs"]
        runs += batch
        if len(batch) < 100:
            break
        page += 1
    # The combined status pages its contexts; its aggregate state covers them
    # all. With no contexts GitHub reports "pending", which means nothing here.
    statuses, page = [], 1
    while True:
        combined = github.get(f"/repos/{UPSTREAM}/commits/{sha}/status?per_page=100&page={page}")
        batch = combined.get("statuses") or []
        statuses += batch
        total = combined.get("total_count") or 0
        if len(batch) < 100 or len(statuses) >= total:
            break
        page += 1
    aggregate = combined.get("state") if total or statuses else None

    conclusions, not_green = {}, []
    for run in runs:
        outcome = run.get("conclusion") if run.get("status") == "completed" else run.get("status")
        outcome = outcome or "pending"
        conclusions[outcome] = conclusions.get(outcome, 0) + 1
        if outcome not in GREEN_CONCLUSIONS:
            not_green.append(f"{outcome}\t{run.get('name')}")
    states = {}
    for status in statuses:
        state = status.get("state") or "pending"
        states[state] = states.get(state, 0) + 1
        if state != "success":
            not_green.append(f"{state}\t{status.get('context')}")

    # The aggregate covers every context, including any the pages missed.
    extra = []
    if aggregate not in (None, "success"):
        extra.append(f"combined {aggregate}")
    if total > len(statuses):
        extra.append(f"{len(statuses)} of {total} read")
    not_green += [f"{e}\tcommit statuses" for e in extra]

    if not runs:
        reason = "no check runs"
    elif not_green:
        reason = ", ".join(f"{n} {k}" for k, n in sorted(conclusions.items()) if k not in GREEN_CONCLUSIONS)
        bad_states = ", ".join([f"{n} {k}" for k, n in sorted(states.items()) if k != "success"] + extra)
        reason = "; ".join(filter(None, [reason and f"check runs: {reason}",
                                         bad_states and f"statuses: {bad_states}"]))
    elif not conclusions.get("success"):
        reason = "no successful check run"
    else:
        reason = None
    return {
        "sha": sha,
        "green": reason is None,
        "reason": reason,
        "checkRuns": {"total": len(runs), "conclusions": dict(sorted(conclusions.items()))},
        "statuses": {"total": max(total, len(statuses)), "states": dict(sorted(states.items())),
                     "combined": aggregate},
        "notGreen": sorted(not_green)[:100],
    }


def read_pin(upstream_ref, pin_file):
    """(sha, source) of the expedited pin, or (None, None)."""
    ref = (upstream_ref or "").strip()
    # PaC leaves an unset custom parameter as its literal placeholder.
    if ref and not ref.startswith("{{"):
        source = "UPSTREAM_REF"
    else:
        ref, source = "", None
        if pin_file.exists():
            for line in pin_file.read_text().splitlines():
                line = line.split("#", 1)[0].strip()
                if line:
                    ref, source = line, ".xlab/upstream-pin.txt"
                    break
    if not source:
        return None, None
    if not SHA_RE.fullmatch(ref):
        sys.exit(f"{source}: expected a full 40-character upstream commit SHA, got {ref[:80]!r}")
    return ref, source


def newest_green(github, max_commits=MAX_COMMITS):
    commits = github.get(f"/repos/{UPSTREAM}/commits?sha=master&per_page={max_commits}")
    passed = []
    for commit in commits[:max_commits]:
        sha = commit.get("sha")
        if not isinstance(sha, str) or not SHA_RE.fullmatch(sha):
            sys.exit(f"unexpected upstream commit {sha!r}")
        summary = ci_summary(github, sha)
        if summary["green"]:
            return summary, passed
        passed.append({"sha": sha, "reason": summary["reason"]})
    return None, passed


def intake_pulls(github):
    pulls = github.get(f"/repos/{FORK}/pulls?state=all&base={BASE}&sort=created&direction=desc&per_page=100")
    return [{"branch": p["head"]["ref"], "sha": p["head"]["sha"], "state": p["state"], "number": p["number"]}
            for p in pulls if p.get("head", {}).get("ref", "").startswith(BRANCH_PREFIX)]


def lookup(github, upstream_ref=None, pin_file=PIN_FILE):
    pin_sha, pin_source = read_pin(upstream_ref, pin_file)
    pin = None
    if pin_sha:
        pin = {**ci_summary(github, pin_sha), "source": pin_source}
    green, passed = newest_green(github)
    return {"green": green, "passed": passed, "pin": pin, "pulls": intake_pulls(github)}


def main(argv):
    if len(argv) not in (2, 3):
        sys.exit("usage: intake_lookup.py OUT_FILE [TOKEN_FILE]")
    out = pathlib.Path(argv[1])
    token = pathlib.Path(argv[2]).read_text().strip() if len(argv) == 3 else None
    result = lookup(GitHub(token), os.environ.get("UPSTREAM_REF"))
    out.write_text(json.dumps(result, indent=2) + "\n")
    green = result["green"]
    print(f"newest green upstream master commit: {green['sha'] if green else 'none'} "
          f"({len(result['passed'])} newer not green)")
    if result["pin"]:
        pin = result["pin"]
        print(f"pin from {pin['source']}: {pin['sha']} ({'green' if pin['green'] else pin['reason']})")
    print(f"{len(result['pulls'])} recent intake pull request(s)")


if __name__ == "__main__":
    main(sys.argv)

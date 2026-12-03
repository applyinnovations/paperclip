#!/usr/bin/env python3
"""Open the upstream checkpoint pull request that intake-push.sh prepared.

Publish half of the weekly upstream intake (.tekton/upstream-intake.yaml):
opens intake/checkpoint-YYYYMMDD -> xlab with the factual intake report as
its body, and labels it. It never enables auto-merge: the Dependency Manager
briefs every checkpoint and the Engineer lands it (paperclip-bootstrap
docs/FORK.md). Stdlib only; the publish step runs it with `python3 -I` from a
separate checkout of the trusted revision, never from the plan task's
workspace.

    intake_pr.py PLAN_DIR PUSHED_BRANCH_FILE TOKEN_FILE

PLAN_DIR is upstream-intake.sh's output, PUSHED_BRANCH_FILE what
intake-push.sh left (absent: nothing to open; deleted once read), TOKEN_FILE a
GitHub token that may open pull requests and labels on the fork.
"""

import json
import pathlib
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

FORK, BASE = "applyinnovations/paperclip", "xlab"
LABELS = [
    "upstream",
    "needs-review: db-migration",
    "needs-review: conflict",
    "needs-review: ci-config",
]
BRANCH_RE = re.compile(r"intake/checkpoint-[0-9]{8}(-[0-9a-f]{7})?")
SHA_RE = re.compile(r"[0-9a-f]{40}")
BODY_LIMIT = 60000


def read_request(plan, pushed):
    """Return the validated pull request to open, or None if nothing was pushed."""
    if not pushed.exists():
        return None
    branch = pushed.read_text().strip()
    pushed.unlink()
    if not BRANCH_RE.fullmatch(branch):
        sys.exit("unexpected pushed branch")
    if (plan / "branch").read_text().strip() != branch:
        sys.exit("pushed branch does not match the plan")
    sha = (plan / "sha").read_text().strip()
    if not SHA_RE.fullmatch(sha):
        sys.exit("unexpected checkpoint sha in plan")
    labels = [label for label in (plan / "labels").read_text().splitlines() if label]
    if not set(labels) <= set(LABELS) or "upstream" not in labels:
        sys.exit(f"unexpected labels in plan: {labels}")
    body = (plan / "body.md").read_text()
    if len(body) > BODY_LIMIT:
        body = body[:BODY_LIMIT] + "\n\n(truncated; the full report is in the upstream-intake run's plan)\n"
    return {"branch": branch, "sha": sha, "labels": labels, "body": body}


class GitHub:
    def __init__(self, token, api="https://api.github.com"):
        self.token, self.api = token, api

    def __call__(self, method, path, data=None, ok=()):
        request = urllib.request.Request(
            self.api + path,
            method=method,
            data=None if data is None else json.dumps(data).encode(),
            headers={
                "Authorization": f"Bearer {self.token}",
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            with error:
                if error.code in ok:
                    return None
                detail = error.read()[:500]
            sys.exit(f"{method} {path}: {error.code} {detail!r}")


def publish(request, github):
    branch = request["branch"]
    owner = FORK.split("/")[0]
    head = urllib.parse.quote(f"{owner}:{branch}", safe=":/")
    if github("GET", f"/repos/{FORK}/pulls?head={head}&state=all"):
        print(f"a pull request from {branch} already exists")
        return
    for label in LABELS:
        github("POST", f"/repos/{FORK}/labels", {"name": label}, ok=(422,))
    pr = github("POST", f"/repos/{FORK}/pulls", {
        "title": f"Merge upstream checkpoint {request['sha'][:12]} into {BASE}",
        "head": branch, "base": BASE, "body": request["body"]})
    github("POST", f"/repos/{FORK}/issues/{pr['number']}/labels", {"labels": request["labels"]})
    print(f"opened {pr['html_url']}")


def main(argv):
    if len(argv) != 4:
        sys.exit("usage: intake_pr.py PLAN_DIR PUSHED_BRANCH_FILE TOKEN_FILE")
    plan, pushed, token_file = (pathlib.Path(arg) for arg in argv[1:])
    request = read_request(plan, pushed)
    if request is None:
        print("no checkpoint branch pushed; nothing to open")
        return
    publish(request, GitHub(token_file.read_text().strip()))


if __name__ == "__main__":
    main(sys.argv)

#!/usr/bin/env python3
"""Read what the upstream intake plan needs from the GitHub API.

Lookup half of the nightly upstream intake (.tekton/upstream-intake.yaml).
The lookup task runs it with `python3 -I` from the trusted checkout with the
run's token, so the plan task (upstream-intake.sh) needs none. Unauthenticated
API reads share GitHub's 60 an hour per address, and every CI pod leaves
through one address, so the nightly run 403'd once other jobs used them up
(APP-1635). Stdlib only.

    intake_lookup.py OUT_FILE [TOKEN_FILE]

Writes OUT_FILE as JSON: tag (upstream's newest stable release, the GitHub
"latest" release), commit (the commit that tag names), pull_requests (how many
fork PRs, any state, come from upstream/<tag>) and checks (upstream's latest
check runs on that commit, one "<conclusion or status>\\t<name>" per run).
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
import urllib.parse
import urllib.request

FORK = os.environ.get("FORK", "applyinnovations/paperclip")
UPSTREAM = os.environ.get("UPSTREAM", "paperclipai/paperclip")
TAG_RE = re.compile(r"v[0-9]+\.[0-9]+\.[0-9]+")
SHA_RE = re.compile(r"[0-9a-f]{40}")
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


def lookup(github):
    tag = github.get(f"/repos/{UPSTREAM}/releases/latest").get("tag_name")
    if not isinstance(tag, str) or not TAG_RE.fullmatch(tag):
        sys.exit(f"unexpected release tag {tag!r}")
    commit = github.get(f"/repos/{UPSTREAM}/commits/{tag}").get("sha")
    if not isinstance(commit, str) or not SHA_RE.fullmatch(commit):
        sys.exit(f"unexpected commit {commit!r} for {tag}")
    head = urllib.parse.quote(f"{FORK.split('/')[0]}:upstream/{tag}", safe=":/")
    pulls = github.get(f"/repos/{FORK}/pulls?head={head}&state=all")
    checks = []
    page = 1
    while True:
        runs = github.get(f"/repos/{UPSTREAM}/commits/{commit}/check-runs"
                          f"?filter=latest&per_page=100&page={page}")["check_runs"]
        checks += [f"{run.get('conclusion') or run.get('status')}\t{run['name']}" for run in runs]
        if len(runs) < 100:
            break
        page += 1
    return {"tag": tag, "commit": commit, "pull_requests": len(pulls), "checks": checks}


def main(argv):
    if len(argv) not in (2, 3):
        sys.exit("usage: intake_lookup.py OUT_FILE [TOKEN_FILE]")
    out = pathlib.Path(argv[1])
    token = pathlib.Path(argv[2]).read_text().strip() if len(argv) == 3 else None
    result = lookup(GitHub(token))
    out.write_text(json.dumps(result, indent=2) + "\n")
    print(f"upstream latest release {result['tag']} at {result['commit']}; "
          f"{result['pull_requests']} intake PR(s); {len(result['checks'])} upstream check run(s)")


if __name__ == "__main__":
    main(sys.argv)

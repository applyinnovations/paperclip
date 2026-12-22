# xlab fork operations

`applyinnovations/paperclip` builds the Paperclip that runs on the xlab
cluster. Fork-specific files live only in `.xlab/` and `.tekton/`, so upstream
merges rarely conflict. `.tekton/` follows the xlab CI scripting standard
([Repository pipelines](https://github.com/applyinnovations/deployments/blob/main/clusters/xlab/manifests/tekton/README.md#repository-pipelines)): it only wires Tasks and calls scripts in
`.xlab/`, which hold the logic, run the same locally and have tests. Upstream's GitHub workflows stay in the tree, but
GitHub Actions is disabled for this repository; CI is Tekton Pipelines-as-Code
in the cluster.

## Branches

| Branch | Holds | Who writes |
| --- | --- | --- |
| `master` | exact mirror of `paperclipai/paperclip` master | the upstream intake job, fast-forward only |
| `xlab` (default) | upstream `master` at a pinned, CI-green checkpoint (`upstream-checkpoint.json`) plus the patches recorded in [patches/](patches/), one file each | pull requests only; merge commits; checks required |
| `feat/*`, `fix/*` | one carried change each | you, as a PR into `xlab` |
| `intake/checkpoint-YYYYMMDD` | an upstream checkpoint being taken in | the intake job pushes the upstream commit; the Engineer resolves on it |
| `upstream/<tag>` | an upstream stable release taken in before the checkpoint train (APP-1763) | nobody (historical) |
| `legacy/*` | retired deployment branches, kept so deployed commits stay reachable | nobody (read-only) |

`xlab` is never rebased or force-pushed: every commit that has been deployed
stays reachable from it.

## Before carrying a change

Every carried patch costs a conflict risk at each upstream intake, so pick the
lowest layer that solves the problem:

| Layer | Where the change lives | Fork cost |
| --- | --- | --- |
| 0 | Outside the fork: the agent runtime image (`xlab-containers`), agent hooks, cluster config (`deployments`), a Paperclip plugin | none |
| 1 | A small, additive, config-driven seam (an env var or config key, off by default), such as `PAPERCLIP_K8S_DEFAULT_RESOURCES` | one small patch, offered upstream |
| 2 | A small bug fix in upstream code | one small patch, offered upstream at once |
| 3 | A redesign of an upstream subsystem | not carried: propose it upstream with our evidence, build it only with upstream's agreement |

A carried change (layers 1 and 2) must be generic: it knows nothing about our
companies, namespaces or cluster ([fork-guard](#carrying-a-change) enforces part
of this). Its record in `.xlab/patches/<slug>.md` links the upstream PR in
*Upstream status*; a record still "Not yet offered" when the change merges is a
follow-up to offer it.

## Carrying a change

1. Branch from `xlab` as `feat/<topic>` or `fix/<topic>`; keep one concern per
   branch.
2. Open a PR into `xlab`. `.tekton/pull-request.yaml` runs `.xlab/ci.sh`
   (`CI_TEST_SCOPE=changed`) in the lean `path:./.xlab#js` shell unless a
   changed path may need cargo (then the full shell; `ci.sh` re-enters it if
   its plan says so after all). `ci.sh` uses [ci_scope.py](ci_scope.py) to
   scope PR work to what changed since the merge base with `xlab`: the `.xlab`
   unit tests run (in parallel, [run_xlab_tests.py](run_xlab_tests.py)) when
   the PR touches `.xlab/`, `.tekton/` or a path they read; every PR validates
   `ci-test-map.txt` and the pnpm pin; docs and fork-meta-only PRs then
   fast-skip install/typecheck/build/vitest; code PRs run frozen install,
   typecheck (two checkers on a `>= 16 GiB` cgroup) and emit-only build for
   the changed packages and their transitive workspace dependents (skipping
   unchanged Rust builds), plus the test files the PR adds or changes (server
   files two at a time on a `>= 16 GiB` cgroup; ci.sh reads the tightest
   `memory.max` on the way up from its own cgroup in `/proc/self/cgroup`,
   since nix-v1's privileged run step sees the node's root at
   `/sys/fs/cgroup`, and logs it as `::: memory: cgroup memory limit ...`)
   and the suites
   [ci-test-map.txt](ci-test-map.txt) lists for high-fan-out sources (such as
   `authorization.ts`; a stale rule fails the check). The full suite takes
   hours on one pod, so
   [tekton/test-full.yaml](tekton/test-full.yaml) runs it nightly on `xlab`,
   as upstream's CI shards packed into the lanes of
   [full-test-lanes.txt](full-test-lanes.txt) (one pod each, at most 3 at
   once; run one with
   `CI_TEST_SCOPE=lane CI_TEST_LANE=<n>`). It is not a Pipelines-as-Code
   pipeline: deployments' `paperclip-test-full-trigger` CronJob creates its
   run for `xlab`'s HEAD, so it never holds one of this repository's PaC
   slots, and CI check pods (priority class `ci-check`) may evict its lanes
   (`ci-background`) when they need the room. Its run is the `test-full-*`
   PipelineRun in `tekton-buildkit` labelled `ci.xlab.now/revision=<sha>`;
   a failure raises `PaperclipFullTestsFailed` for a fix-forward issue. It is
   signal only: no release waits for it
   (see [One promotion pipeline](#one-promotion-pipeline)). Run the
   PR checks locally with
   `CI_TEST_SCOPE=changed CI_BASE_REF=origin/xlab nix develop ./.xlab --command .xlab/ci.sh`.
   In Tekton, `ci.sh` first makes the nixos/nix image look like upstream's
   Ubuntu runner (FHS loader, the toolchain in `/usr/bin`, an unprivileged
   test user under a child reaper) rather than editing upstream's tests.
   When a test fails only in our CI, fix that environment first.
   A PR stacked on another PR's branch gets both checks too, run against
   `xlab`: it is tested as the whole stack it would bring in.
   If the target has advanced, Tekton constructs an offline merge in its
   disposable checkout. It logs the reviewed head, fetched target and tested
   tree. Conflicts fail before Nix. The fork guard still examines the original
   commit history. A later target move requires a fresh check on the combined
   tree. Only the post-merge full suite qualifies a release.
3. Record the change in its own file, `.xlab/patches/<slug>.md`, where
   `<slug>` is the branch topic without `feat/`, `fix/` or `security/`
   (lowercase, `[a-z0-9-]+`; `fix/kubernetes-sandbox-v1beta1` →
   `kubernetes-sandbox-v1beta1.md`). A follow-up to a carried change edits
   that change's file instead. One file per change means parallel PRs never
   edit the same file, so they do not conflict over the record. The format:

   ```md
   # <What the change does>

   - Branch: `fix/<topic>` ([#<n>](https://github.com/applyinnovations/paperclip/pull/<n>))
   - Upstream status: <Not yet offered | link to the upstream PR | Fork-only, never upstreamed>
   - Disposition: <drop-on-upstream | upstream-pr | decouple-plugin | keep-minimal>
   - Review-by: YYYY-MM-DD
   - Why-not-Layer-0: <Why this needs a new fork patch>

   <Why we carry it, as prose. Name related changes by their file, e.g.
   "Extends `per-company-github-apps.md`".>
   ```

   The *Disposition* is what we do with the patch (paperclip-bootstrap
   `docs/FORK.md`): exactly one of the four values, optionally in backticks
   and optionally followed by a short rationale on the same line
   (`` - Disposition: `upstream-pr` — generic, offered upstream ``).

   `tekton-xlab / fork-guard-` (below) fails a PR that changes anything
   outside `.xlab/`, `.tekton/` and `OWNERS` without adding, editing or
   deleting a patch file, and a PR whose patch file breaks the format. There
   is no shared index: the table and the upstream base are built on demand
   with `python3 .xlab/fork_guard.py patches [REV]` (for release notes and
   reviews).
4. If the change is general-purpose, offer it upstream and link the PR. Once
   upstream ships it, the next intake merge carries upstream's version; remove
   ours and delete its patch file.

## fork-guard: patches stay generic

Every carried patch must be something upstream could merge: generic,
upstream-quality, and knowing nothing about this deployment. A system checks
that, not a reviewer's memory: `.tekton/fork-guard.yaml` runs
`.xlab/fork_guard.py check` on every pull request as
`tekton-xlab / fork-guard-`. The script and its deny-list come from a
separate checkout of `xlab`, never the pull request's or the branch it
targets, so a pull request cannot loosen the check it is held to; a change to
either applies from the PR after the one that merges it.

Relative to the PR's merge base with `xlab`, it fails when the PR:

1. **Changes a migration.** Any added, edited or deleted path under
   `packages/db/src/migrations/` (SQL, `meta/_journal.json`, snapshots) must
   then be byte-identical (same blob and mode, or absent in both) to that path
   in the head's *upstream reference*. That is the newest upstream `master`
   commit the head contains (the pinned checkpoint, released or not), unless
   it is older than the newest upstream stable release (`vX.Y.Z` tag) the
   head contains, in which case that release. Upstream cuts releases on a
   branch off `master`, so `xlab` on a release keeps the release as its
   reference until it takes a newer checkpoint. The reference comes from git
   history, not from a file a PR could edit. The fork never authors a
   migration: fork state belongs in config, env or plugin storage. A
   checkpoint intake brings upstream's migrations unchanged and passes, even
   ones upstream has not released. A resolution that edits one fails. So
   does a fork-authored migration, or one copied in without merging the
   upstream commit that adds it.
2. **Adds a deployment name.** An added line (or added file name) outside
   `.xlab/`, `.tekton/` and `OWNERS` containing a term from
   [fork-guard-denylist.txt](fork-guard-denylist.txt), as a whole word in any
   case (`XlabLogin` and `id.xlab.now` match; `UxLab`, `checkboxLabel` and
   `replayable` do not). Lines that the upstream reference has in the same file
   are not counted, so an intake of upstream's own "a playable video" passes.
   Only added lines count: existing fixtures that still carry our names do
   not block, until they are cleaned up.
3. **Changes the fork without recording it.** Any change outside `.xlab/`,
   `.tekton/` and `OWNERS` needs at least one `.xlab/patches/<slug>.md`
   added, edited or deleted in the same PR. An upstream intake, a PR whose
   head's upstream reference `xlab` does not contain, is exempt: the merge
   brings upstream's changes, and the intake PR is reviewed by its labels.
   Every PR, intake or not, also fails when an added or edited file under
   `.xlab/patches/` is not `<slug>.md` with a `[a-z0-9-]+` slug, does not have
   exactly one `# ` title, lacks a non-empty `Branch:` or
   `Upstream status:` line, or does not have exactly one `Disposition:` line
   whose value is `drop-on-upstream`, `upstream-pr`, `decouple-plugin` or
   `keep-minimal` (optionally in backticks, optionally followed by a
   rationale), and when it brings back the retired
   `.xlab/PATCHES.md` (see the recipe below). The unit suite checks every carried
   record for a valid disposition. The guard reads files as data with
   `git show` and never executes them.

4. **Grows the patch inventory past the ceiling.** Outside upstream intakes,
   the guard counts `.xlab/patches/*.md` at the merge base of `BASE` and
   `HEAD` and compares that count with `HEAD`. This isolates the PR's
   changes from additions and deletions that landed on the target branch
   after the PR diverged. Growth above the target of 15 prints a warning. Growth
   above the ceiling of 185 fails. An unchanged or smaller count always
   passes this rule, even if the base already exceeds the ceiling. Extend
   the existing logical record or retire a superseded `drop-on-upstream`
   patch in the same PR. After each weekly reduction, lower
   `PATCH_COUNT_CEILING` in `fork_guard.py` toward `PATCH_COUNT_TARGET`.
   No shared counter needs updating.

5. **Adds a record without a review date or justification.** When `HEAD`
   carries more than 15 patches, each new record in the PR diff needs both
   fields below exactly once, even when another record is removed. Upstream
   intakes are exempt.

   - `Review-by` must be a calendar date in `YYYY-MM-DD` format. The window
     starts on the commit date of `HEAD` (`git show -s --format=%cs HEAD`)
     and ends 30 days later for `drop-on-upstream` or 90 days later for
     other dispositions. Both endpoints count.
   - `Why-not-Layer-0` must explain why a plugin, `deployments`,
     `xlab-containers`, configuration or an existing patch cannot cover
     the change.

   On edits both fields are optional. If supplied, use a single valid date
   and a non-empty rationale. The date window only applies to new records
   above target, so an overdue date does not block an edit.

Run it locally before opening the PR (it fetches upstream's tags and `master`
into `refs/fork-guard/`; `FORK_GUARD_NO_FETCH=1` skips that):

```sh
python3 .xlab/fork_guard.py check origin/xlab HEAD
```

`report` lists every deny-list match in a tree (default `HEAD`) outside
`.xlab/`, `.tekton/` and `OWNERS` that its upstream reference does not have, for
the cleanup of existing fixtures. It never fails:

```sh
python3 .xlab/fork_guard.py report origin/xlab
```

`patches` prints the carried-patch table (Change | Branch | Why | Upstream
status) from `.xlab/patches/` at a revision (default `HEAD`), headed by the
upstream reference that revision is based on. It never fails on content:

```sh
python3 .xlab/fork_guard.py patches origin/xlab
```

Use `stats [REV] [--json] [--as-of YYYY-MM-DD]` to inspect the inventory
at a revision (default `HEAD`) without fetching upstream. It reports the
total, ceiling, target, disposition counts, sorted `drop-on-upstream` slugs,
the count without a usable review date and overdue records. A review is
overdue only if its date precedes today or the supplied date.

```sh
python3 .xlab/fork_guard.py stats
python3 .xlab/fork_guard.py stats origin/xlab --json --as-of 2026-12-14
```

Tests: `.xlab/test_fork_guard.py` (run with the other `.xlab` tests in every
PR's checks).

### Open PR conflicts on PATCHES.md

`.xlab/PATCHES.md` was one shared table, so almost every open PR conflicted
with every other on it. It is now split into `.xlab/patches/`. A branch that
still adds a row to `PATCHES.md` gets one last conflict (modify/delete) when it
merges `xlab`. Resolve it this way:

1. Take the deletion: `git rm .xlab/PATCHES.md`.
2. Move your row into `.xlab/patches/<slug>.md` in the format above (*Change*
   becomes the title, *Branch* and *Upstream status* become two of the lines,
   plus a *Disposition* line,
   *Why we carry it* becomes the prose). If your row changed an existing row,
   edit that change's file instead.
3. Commit the merge and run
   `python3 .xlab/fork_guard.py check origin/xlab HEAD`.

A branch that keeps `PATCHES.md` fails fork-guard with a pointer here.

## Taking upstream

Policy: paperclip-bootstrap `docs/FORK.md` (Option B, APP-1763). `xlab`
follows upstream `master` at pinned, CI-green checkpoints, on a weekly train
and an on-demand expedited track, through one pipeline,
`.tekton/upstream-intake.yaml`.

### Weekly checkpoint train

Every Monday (Australia/Brisbane) the `deployments` `nightly-cron-trigger`
starts `upstream-sync-` through the Pipelines-as-Code incoming webhook (its
endpoint line has day `1`). The run:

1. Fast-forwards `master` to upstream `master`.
2. Picks the checkpoint: the newest upstream `master` commit whose CI is
   green. Every check run (the latest per name) completed as `success`,
   `skipped` or `neutral` with at least one `success`, and every commit
   status, if any, is `success`: every page of contexts, and the combined
   state, which covers them all. A pending, cancelled, failed or timed-out
   run is not green, since it verified nothing. The lookup walks back up to
   100 commits, and the report lists the newer ones it passed over and why.
3. Does nothing more when `xlab` already contains that commit or a fork PR
   already proposes it: the PR's head contains it, also after the Engineer
   adds resolution and checkpoint-record commits.
4. Otherwise pushes the upstream commit as `intake/checkpoint-YYYYMMDD`
   (Brisbane date, with `-<short sha>` added if the name is taken). It
   trial-merges the commit into `xlab` and opens the PR into `xlab`, labelled
   `upstream` plus `needs-review: db-migration`, `needs-review: conflict`
   and/or `needs-review: ci-config`.

Keep the checkpoint limited to the upstream merge and required compatibility
work. Explain each additional product commit with an `Intake-Compatibility:`
Git trailer naming the upstream change it repairs. The trusted guard excludes
commits already in the target or upstream, rejects folded feature commits and
checks for the trailer. Review the merge resolution itself for hidden additions.
`/test-full` on that isolated head is optional signal. After merge, record the
checkpoint's `test-affected` and `fork-guard` baseline before bringing
discretionary work into the release. Fix failures forward in separate PRs.

The PR body is the **factual intake report**. It covers:

- the checkpoint and its upstream CI summary;
- every migration and schema path, and other paths the broad database rule
  matches;
- upstream `.tekton/` or `.xlab/` changes;
- the merge conflict map: each conflicted path, its conflict hunks and the
  patch records whose PRs changed it;
- the carried patches whose files the range touches;
- the checkpoint record;
- the commits, with a compare link for all of them.

The report, and the Dependency Manager's intake brief built from it, are
facts only. Every decision (conflict resolution, drop-vs-keep, each patch's
`Disposition:`, refactoring) is the Engineer's. The PR is **never
auto-merged**, even when clean. The Engineer merges `xlab` into the branch,
resolves it, commits the report's record as `.xlab/upstream-checkpoint.json`
and updates `.xlab/patches/*.md`. It lands as one merge commit after its
gates (FORK.md "Gates on a checkpoint PR").

`.xlab/upstream-checkpoint.json` on `xlab` records the checkpoint it is on:

- `sha`: the full upstream commit;
- `date`: when the checkpoint was taken (ISO-8601, UTC);
- `source`: `weekly`, `UPSTREAM_REF` or `.xlab/upstream-pin.txt`;
- `previous`: the merge base with `xlab` before it;
- `commitCount`: commits since `previous`;
- `ciChecks`: the upstream CI summary;
- `migrations`: status and path of each changed path under
  `packages/db/src/migrations/` and `packages/db/src/schema/`.

### Expedited track

For an upstream fix that can't wait for Monday, pin its commit. It must be on
upstream `master` and green, like any checkpoint:

- **`UPSTREAM_REF=<sha>`**: start a run with that incoming-webhook parameter
  (a full 40-character SHA). It applies to that run only.
- **`.xlab/upstream-pin.txt`**: merge a PR into `xlab` whose file holds the
  SHA (`#` comments allowed), then start a run. The pin applies to every run
  until `xlab` contains it. After that it is ignored, and the next report
  asks for the file to be deleted.

An expedited run is the same pipeline with the same report, brief, Engineer
decisions and gates. An urgent `xlab`-only fix is a normal `fix/<topic>` PR
with its patch record, released without waiting for the train.

To start a run by hand (the secret is `nightly-cron-webhook-key` in
`tekton-pipelines`):

```sh
printf '{"repository":"paperclip","branch":"xlab","pipelinerun":"upstream-sync-","secret":"%s","params":{"UPSTREAM_REF":"<sha>"}}' "$SECRET" |
  curl -fsS -H 'Content-Type: application/json' -X POST --data-binary @- \
    http://pipelines-as-code-controller.pipelines-as-code.svc.cluster.local:8080/incoming
```

Leave out `params` for a pin-file or weekly run. The parameter needs the
`paperclip` Repository in `deployments` to declare `UPSTREAM_REF` (in
`spec.params` with an empty value, and in `incoming[].params`). Without that
declaration PaC leaves the placeholder, and the lookup treats it as no pin.

### One promotion pipeline

Weekly checkpoints, expedited pins and `xlab`-only expedited fixes all ship
the same way once merged into `xlab`:

1. **`paperclip-staging` migration rehearsal** when the range changes
   `packages/db/src/migrations` (the report's migrations,
   `needs-review: db-migration`).
2. **`xlab-containers`** builds the images (a push to `xlab` triggers it; see
   [Shipping](#shipping)).
3. **`deployments`** pins `tag@digest`. A range with migrations gets its own
   PR and `migration-approval`.
4. **Production verification** by the Release Manager, rolling back to the
   previous `tag@digest` if the release regresses.

`test-full` is not a step: a blocked bug fix costs more than an occasional
regression that production verification catches. The nightly run still
posts `tekton-xlab / test-full-passed-` through deployments' trigger as
signal, and a failure raises `PaperclipFullTestsFailed`.

### How the pipeline is split

`.tekton/upstream-intake.yaml` runs in a single pod with bounded `emptyDir`
volumes (zero PVCs) and Tekton step-isolated workspaces:

`.xlab/upstream-intake.sh` plans without credentials (run it locally to see
the plan). It fetches, checks the `master` mirror and runs
`.xlab/intake_plan.py`, which picks the checkpoint, trial-merges it and writes
the plan (`branch`, `sha`, `labels`, `body.md`, `upstream-checkpoint.json`).

Its GitHub API reads come from the `lookup` step (`.xlab/intake_lookup.py`):
upstream `master`'s commits with their check runs and statuses, the pin, and
recent intake PRs. `lookup` makes them with the run's App token before the
`plan` step starts and hands them over as `lookup.json`. Anonymous reads share
GitHub's 60 an hour per address with every CI pod on the cluster, and the
nightly run failed with 403s (APP-1635). Run locally without a lookup file,
the plan makes them anonymously.

The `push` (`.xlab/intake-push.sh`) and `pull-request` (`.xlab/intake_pr.py`)
steps push and open the PR. `lookup`, `push`, and `pull-request` run their
scripts, and read the pin, from a separate read-only `trusted` checkout of
`/.xlab/` at the run's revision. The `plan` step mounts neither credentials nor
`trusted`, so nothing `plan` ran can change them. Their tests run in every
pull request's checks that touches `.xlab/` or `.tekton/`, and in every
nightly run: `python3 .xlab/run_xlab_tests.py`.

The publish task pushes `master` and `intake/checkpoint-*` over SSH with
`paperclip-intake-deploy-key` (tekton-buildkit), a write deploy key for this
repository. It only ever pushes upstream's own commits: it refuses a planned
SHA that is not on upstream `master`. Upstream changes `.github/workflows/`,
which the Pipelines-as-Code GitHub App is not allowed to push, and the "master
mirrors upstream" ruleset lets only this deploy key and the App update
`master`. GitHub Actions is disabled on this fork, so those workflow files
never run here. The clone and the pull request use the run's App token.

Upstream runs its full test suite on its own runners, so the intake trusts a
green checkpoint's results instead of re-running them. The intake PR's own
check runs only the test files that differ from upstream (our patches and the
merge resolution; `.xlab/ci.sh`). The nightly `test-full` reports what our
patches and our CI environment change elsewhere, after release if need be.

The `needs-review: db-migration` rule is deliberately broad (`MIGRATION_RE`
in `intake_plan.py`): `packages/db/**`, any `migration(s)` or `schema`
directory, `*.sql`, and any path containing `migrat` or `drizzle`. A false
positive only costs a review.

Paperclip records applied migrations by content hash, so migrations only on an
old branch are ignored rather than blocking newer ones.

`xlab` is the default branch, so Pipelines-as-Code runs its `.tekton/`, and
those pipelines run `.xlab/` and hold the intake's deploy key. The fork is
public and takes in upstream, so an upstream change to those paths could
otherwise give upstream our CI credentials; `needs-review: ci-config` flags
it. Upstream has neither directory today.

## Running tests locally

Agents and humans run checks with one command, from any directory in the
checkout:

```sh
.xlab/dev.sh test server/src/__tests__/activity-service.test.ts   # files or dirs
.xlab/dev.sh test packages/adapter-utils -- -t "billing"          # vitest args after --
.xlab/dev.sh test                                                 # test files changed on this branch
.xlab/dev.sh typecheck                                            # packages changed on this branch
.xlab/dev.sh typecheck @paperclipai/server packages/db            # named packages
.xlab/dev.sh pr-check                                             # full local PR gate (mirrors Tekton)
.xlab/dev.sh pr-check --base origin/xlab                          # explicit base ref
.xlab/dev.sh retry-failed                                         # re-run only files that failed last run
.xlab/dev.sh retry-failed -- -t "case name"                       # filter within failed files
.xlab/dev.sh install-hooks                                        # install git pre-push gate
.xlab/dev.sh runnerd                                              # build paperclip-runnerd when a suite needs the real binary
.xlab/dev.sh run pnpm exec vitest run --project @paperclipai/ui   # anything else, same environment
```

### Mandatory local dev loop (and pre-push gate)

Never run bare `pnpm test` or `pnpm test:run` in an agent sandbox: it runs the
entire suite in one process, exhausts sandbox CPU/memory, and bypasses
`dev.sh`'s clean environment (leaving empty provider env vars such as
`OPENAI_BASE_URL=` that crash imports before tests run).

Use this tight local loop instead of push-and-pray CI cycles:

```text
Edit -> .xlab/dev.sh test <file> -> .xlab/dev.sh pr-check -> loop .xlab/dev.sh retry-failed -> final .xlab/dev.sh pr-check -> push once
```

1. **Iterate on the target file(s)**: `.xlab/dev.sh test <file>` runs only the
   file(s) you name in the clean Nix toolchain (preserving `TMPDIR` so warm
   embedded-Postgres and Node compile caches are reused).
2. **Run the local PR gate**: invoke `.xlab/dev.sh pr-check [--base <ref>]`
   (base defaults to `origin/xlab`, falling back to `xlab`) in the **foreground**
   as its own shell call (never chained after `git commit`):

   ```sh
   timeout 590 .xlab/dev.sh pr-check > /tmp/prc.log 2>&1; echo exit=$?; tail -40 /tmp/prc.log
   ```

   If it hits the timeout (exit `124`), run it once more in the background and
   stay in the turn until it finishes. Never end the turn while `pr-check` is
   running (`idle_after_result` loses the result), and run only one `pr-check`
   at a time.

   The gate mirrors Tekton's PR checks:
   - runs `python3 -I .xlab/fork_guard.py check <base> HEAD` (and warns if the
     working tree is dirty);
   - runs `.xlab` Python unit tests, one module per process, up to
     `XLAB_TESTS_WORKERS` (default `min(4, CPUs)`) at a time
     (`python3 .xlab/run_xlab_tests.py`);
   - selects the exact affected test files via `git diff`,
     `.xlab/ci_test_map.py`, working-tree `*.test.*` files, and
     `.xlab/ci_scope.py plan`;
   - fast-skips install/typecheck/build/vitest when `mode=skip` (docs or
     fork-meta only);
   - runs scoped low-memory typecheck on `typecheck_packages` and affected
     standalone packages;
   - runs scoped/full emit-only builds (`PAPERCLIP_TSC_EMIT_ONLY=1`, using
     `ci_scope.py server-fast-build-cmd` when `paperclip-runner` Rust is
     unchanged) and standalone package builds matching `.xlab/ci.sh`;
   - runs the exact affected test files split into `server/*`, workspace,
     `tests/runner-e2e/*`, and standalone buckets, writing merged Vitest JSON
     to `.xlab/.cache/last-vitest.json` and deduped repo-relative failed test
     paths to `.xlab/.cache/failed-tests.txt`;
   - invalidates `.xlab/.cache/pr-check.passed` on any failure, and on 0
     failures with a clean working tree clears `.xlab/.cache/failed-tests.txt`
     and stamps `HEAD` + UTC timestamp into `.xlab/.cache/pr-check.passed`.
3. **Fix only what failed**: if `pr-check` fails, edit and run
   `.xlab/dev.sh retry-failed [-- <vitest args>]`. It re-runs only the files
   in `.xlab/.cache/failed-tests.txt`, prunes files that now pass, and exits
   `0` once every previously failed file passes — then prompts for one final
   clean `.xlab/dev.sh pr-check` before pushing.
4. **Install the local pre-push hook** once per clone/worktree:
   `.xlab/dev.sh install-hooks` installs `.xlab/pre-push-hook.sh` at
   `git rev-parse --git-path hooks/pre-push` (backing up any existing non-xlab
   hook). On `git push`, the hook verifies `fork_guard.py` and checks that
   `.xlab/.cache/pr-check.passed` matches the pushed commit SHA. For
   work-in-progress saves, bypass the gate by setting `ALLOW_WIP_PUSH=1` or
   prefixing the top commit subject with `wip(` or `wip:`.

What it does, so nobody has to:

- Enters this directory's toolchain shell as `nix develop path:.xlab`. The
  `path:` matters: a plain `./.xlab` makes Nix copy the whole repository into
  the store first, and again after every edit (14 s cold and 5 s per edit,
  against 1.5 s and 1.2 s). On every push to `xlab`, `.tekton/devshell-cache.yaml`
  publishes the shell's closure to niks3, so a new sandbox substitutes it over
  the LAN and compiles nothing.
- Drops the sandbox's `BASH_ENV`, which resets `PATH` in every
  non-interactive bash and would hide the toolchain from the script and from
  the shells tests start.
- Restores the pre-built compressed `pnpm` store (`packages.x86_64-linux.pnpmDeps`)
  from niks3 via `.xlab/pnpm_cache.sh restore --fallback-ok` (substitute-only,
  never builds locally) before running `pnpm install --frozen-lockfile --prefer-offline`
  (and `.xlab/ci.sh` does the same into `$PWD/.xlab/.cache/pnpm-store`; in
  Tekton, where the checkout volume is only 10Gi, it uses `/tmp/ci-pnpm-store`
  instead when the pin is stale, at the cost of copying `node_modules` rather
  than hard-linking it). Any cache miss or unreachable `niks3` logs one line
  and falls back to plain `pnpm install`; set `XLAB_PNPM_CACHE=0` to bypass
  the restore step.
- The store is the one pinned in `.xlab/pnpm-deps.json`, and
  `devshell-cache` builds and publishes it only while that pin matches
  `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.npmrc`, the `package.json` files
  and `patches/`. A pull request that changes any of them must refresh the
  pin in the same change: `test-affected` (and `.xlab/dev.sh pr-check`) fail
  with `STALE PIN` otherwise, and `test-affected` prints the refreshed file
  to commit. Where `/nix` has 12 GiB free you can write it yourself with
  `.xlab/pnpm_cache.sh compute-hash --write` (about 4 minutes). Until the
  change merges and `devshell-cache` publishes the new store, its own runs
  install from the registry.
- Runs `pnpm install --frozen-lockfile --prefer-offline` only when the contents of
  `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.npmrc`, a `package.json` or
  `patches/` changed since the last install in this checkout, whether the
  change is committed, staged, unstaged or a new file (stamp in
  `node_modules/.xlab-dev-install`), and builds
  `@paperclipai/shared` and `@paperclipai/plugin-sdk` only when their sources
  changed (`scripts/ensure-plugin-build-deps.mjs`; the server imports the
  SDK's `dist/`). Everything else exports its TypeScript sources, so tests
  need no `pnpm build`.
- Links the toolchain's `libstdc++` beside embedded Postgres' bundled ICU, as
  `ci.sh` does. Agent images ship nix-ld at the FHS loader path, so the
  Postgres binaries start as an ordinary user.
- Restores the per-base-commit server TypeScript layer cache
  (`server/node_modules/.cache/paperclip-typecheck/`, `.tsbuildinfo` + `dts/`
  declarations, ~2.8 MiB zstd-compressed) from local cache or niks3 via
  `.xlab/typecheck_cache.sh restore --fallback-ok` (substitute-only, walking up
  to 10 first-parent ancestors of the merge base; set `XLAB_TYPECHECK_CACHE=0`
  to bypass), skips the duplicate `@paperclipai/paperclip-runner
  build:typescript` when `pr-check` prep just built it, and runs
  `server/scripts/typecheck-layers.mjs --checkers 2` when cgroup memory is
  `>= 10 GiB` (keeping `--singleThreaded` below 10 GiB; APP-4905).
- Runs tests and typechecks with a clean environment (toolchain, cache and
  locale variables only), as on upstream's runners. Agent sandboxes export
  provider variables set to empty strings (`OPENAI_BASE_URL=` makes
  `@ai-sdk/openai` throw at import, so whole server suites fail before a
  test runs), `PAPERCLIP_*` run context and credentials.
- Sends `tests/runner-e2e` to its own Vitest config and its `node:test`
  files to Node, as `ci.sh` does; the root projects exclude that suite. A
  directory at or inside it is expanded into its test files, and a directory
  above it (`tests`, `.`) runs both the root projects and that suite. The
  exit code is non-zero when any runner fails.
- Never builds Rust unless asked: `typecheck` runs `paperclip-runner`'s
  TypeScript half unless something under `packages/paperclip-runner/runner/`
  changed, and `runnerd` (or `XLAB_DEV_RUNNERD=1`) rebuilds the binary only
  when a Rust source, manifest or `Cargo.lock` is newer than it.

Measured on 2026-12-04 in an agent sandbox (4 CPUs on a node at load ~50):

| Step | Time |
| --- | --- |
| Enter the shell, cold sandbox / warm | 1.5 s / 1.2 s |
| First `pnpm install`, empty pnpm store (3.0 GB store, 3.4 GB `node_modules`) | 355 s |
| Re-install with the store warm / nothing changed | 27 s / skipped |
| `test packages/adapter-utils/src/billing.test.ts` (13 tests) | 2.5 s |
| `test server/src/__tests__/activity-service.test.ts` (20 tests, embedded Postgres) | 58–75 s |
| `typecheck packages/adapter-utils` | 3.8 s |

Re-measured on 2026-12-04 in another agent sandbox (4 CPUs, node at load
50–100), warm, wall clock for the whole `dev.sh test` command, two runs each:

| `dev.sh test …` | Tests | Wall clock |
| --- | --- | --- |
| `packages/adapter-utils/src/billing.test.ts` | 13 passed | 2.8 s / 2.6 s |
| `server/src/__tests__/issue-context-usage.test.ts` (embedded Postgres) | 1 passed | 29.6 s / 19.0 s |
| `server/src/__tests__/activity-service.test.ts` (embedded Postgres) | 20 passed | 54 s / 90 s (Vitest duration) |
| `server/src/__tests__/project-icon-persistence.test.ts` (embedded Postgres) | 4 passed | 115 s / 88 s |

A server suite's time is almost all Vite transforming and importing the
server's module graph (85–95 % of the run); starting Postgres and the tests
themselves take seconds. The pnpm store lives under the sandbox's `/tmp`
(the 1 GiB `.cache` volume cannot hold it), so each new sandbox pays the first
install once.

## Shipping

A push to `xlab` (`.tekton/push.yaml`) asks `applyinnovations/xlab-containers`
to move its `paperclip` input to the new commit. That repo builds the server
and agent images, publishes them to `registry.xlab.now`, and Flux deploys them
through `applyinnovations/xlab-deployments`. Migrations run in the server's
init container; CNPG point-in-time recovery covers a bad one.

## Signing in with Keycloak

The server uses the OIDC sign-in from [doc/OIDC.md](../doc/OIDC.md) with
provider ID `xlab`, so Keycloak's registered callback stays
`/api/auth/callback/xlab`. Sign-up is disabled, and email matching never links
accounts. An existing password user links once:

1. Sign in with email and password.
2. Settings → Profile → Single sign-on: enter the password, select **Link**.
3. Complete the Keycloak sign-in within five minutes in the same session.

After that, use **Sign in with xlab**.

`PAPERCLIP_AUTH_DISABLE_PASSWORD_LOGIN=true` turns off password sign-in on the
server ([doc/OIDC.md](../doc/OIDC.md#oidc-only-sign-in)). Link every
administrator first: an unlinked account cannot sign in. For break-glass, set
the flag to `false` and restart.

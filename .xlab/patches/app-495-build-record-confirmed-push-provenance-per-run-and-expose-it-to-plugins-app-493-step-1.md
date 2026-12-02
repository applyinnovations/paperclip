# Confirmed GitHub push provenance per run (`POST /runtime-tools/github/push-attempts`, `ctx.githubApp.recordPushEvidence`, `ctx.githubApp.listBranchUpdates`)

- Branch: `APP-495-build-record-confirmed-push-provenance-per-run-and-expose-it-to-plugins-app-493-step-1` ([#113](https://github.com/applyinnovations/paperclip/pull/113))
- Upstream status: Not yet offered; generic, upstream candidate

The GitHub approval gate needs to know which authenticated run actually updated a PR branch, even across overlapping runs or runs from another issue, rather than heuristically matching push times against the last 100 runs on the linked issue. The managed `git` launcher now reports per-ref push updates from git's packet trace with the run's capability, the host verifies GitHub `push` webhook evidence and derives `attempted` / `confirmed` / `unattributed` / `ambiguous` state on read with keyset pagination and an explicit `complete` flag. Stored company-scoped as terminal `github_push_provenance` records in `external_objects` (`isTerminal: true`, `nextRefreshAt: null`, no FK to runs) so no fork migration is carried

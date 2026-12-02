# Project default execution policy (`executionWorkspacePolicy.defaultIssueExecutionPolicy`)

- Branch: `APP-107-paperclip-project-default-execution-policy-so-every-build-issue-gets-its-review-stage-at-creation`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

Why `keep-minimal`: the defaults must be on the issue row when it is inserted, inside `issues.create`, so that the first assignee wake already sees the review stage. Plugin `issue.created` events fire after the insert and run asynchronously, so a plugin would leave a window in which the issue runs, or is closed, with no review stage. The policy logic already lives in its own file (`server/src/services/project-default-execution-policy.ts`), so `issues.ts` carries only the guard and one call in the create path. Upstream has no equivalent to drop onto: [paperclipai/paperclip#15267](https://github.com/paperclipai/paperclip/pull/15267) (company and project default `executionPolicy` at issue create) was closed without merge on 2026-12-01. Re-check at each checkpoint, and switch to `drop-on-upstream` if upstream ships it.

Review stages existed only when an author remembered them: on 2026-11-23 none of 106 issues had any, and the approval gate (APP-2) reads review-stage decisions on the issue a PR links to, so 14 of 15 open deployments PRs had nothing it could accept. A project now declares stages (e.g. review by the Code Reviewer) that `issues.create` adds to every new issue with no stages of its own, on every creation path. Stored in the project's existing `execution_workspace_policy` jsonb beside `authorizationPolicy`, so no migration; set through the project API and the company package (`.paperclip.yaml`), which names agents by slug and resolves them in the importing company. No behaviour change for projects without one

APP-1806: an issue assigned to a person at creation (`assigneeUserId`) does not get the defaults, for agent and board callers alike, so a hand-off has no review stage to send it to `in_review`. Stages the caller gives it are kept. Reassignment on PATCH is unchanged.

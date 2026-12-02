# Project default execution policy (`executionWorkspacePolicy.defaultIssueExecutionPolicy`)

- Branch: `APP-107-paperclip-project-default-execution-policy-so-every-build-issue-gets-its-review-stage-at-creation`
- Upstream status: Not yet offered; generic, upstream candidate

Review stages existed only when an author remembered them: on 2026-11-23 none of 106 issues had any, and the approval gate (APP-2) reads review-stage decisions on the issue a PR links to, so 14 of 15 open deployments PRs had nothing it could accept. A project now declares stages (e.g. review by the Code Reviewer) that `issues.create` adds to every new issue with no stages of its own, on every creation path. Stored in the project's existing `execution_workspace_policy` jsonb beside `authorizationPolicy`, so no migration; set through the project API and the company package (`.paperclip.yaml`), which names agents by slug and resolves them in the importing company. No behaviour change for projects without one

APP-1806: an issue assigned to a person at creation (`assigneeUserId`) does not get the defaults, for agent and board callers alike, so a hand-off has no review stage to send it to `in_review`. Stages the caller gives it are kept. Reassignment on PATCH is unchanged.

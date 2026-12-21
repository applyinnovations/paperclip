# Project default execution policy (`executionWorkspacePolicy.defaultIssueExecutionPolicy`)

- Branch: `APP-107-paperclip-project-default-execution-policy-so-every-build-issue-gets-its-review-stage-at-creation`; `feat/project-default-execution-policy`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal — the defaults must be on the issue row at insert inside `issues.create` (see below); the policy logic already lives in `project-default-execution-policy.ts`. Generic: offer upstream (upstream #15267 closed unmerged) and switch to `drop-on-upstream` if upstream ships an equivalent
- Review-by: 2027-03-14

Why `keep-minimal`: the defaults must be on the issue row when it is inserted, inside `issues.create`, so that the first assignee wake already sees the review stage. Plugin `issue.created` events fire after the insert and run asynchronously, so a plugin would leave a window in which the issue runs, or is closed, with no review stage. The policy logic already lives in its own file (`server/src/services/project-default-execution-policy.ts`), so `issues.ts` carries only the guard and one call in the create path. Upstream has no equivalent to drop onto: [paperclipai/paperclip#15267](https://github.com/paperclipai/paperclip/pull/15267) (company and project default `executionPolicy` at issue create) was closed without merge on 2026-12-01. Re-check at each checkpoint, and switch to `drop-on-upstream` if upstream ships it.

Review stages existed only when an author remembered them: on 2026-11-23 none of 106 issues had any, and the approval gate (APP-2) reads review-stage decisions on the issue a PR links to, so 14 of 15 open deployments PRs had nothing it could accept. A project now declares stages (e.g. review by the Code Reviewer) that `issues.create` adds to every new issue with no stages of its own, on every creation path. Stored in the project's existing `execution_workspace_policy` jsonb beside `authorizationPolicy`, so no migration; set through the project API and the company package (`.paperclip.yaml`), which names agents by slug and resolves them in the importing company. No behaviour change for projects without one

APP-1806: an issue assigned to a person at creation (`assigneeUserId`) does not get the defaults, for agent and board callers alike, so a hand-off has no review stage to send it to `in_review`. Stages the caller gives it are kept. Reassignment on PATCH is unchanged.

## Folded follow-up records

These records extended this change's own carried code and could not ship or drop without it, so they are one logical carried change (APP-6890). Their text is kept as it was; their branches and PRs are on the `Branch:` line above.

### Project default execution policy enforcement, full policy validation, portability, and `in_review` create stage init

Folded from `project-default-execution-policy.md` (APP-6890). Former upstream status: Not yet offered; generic, upstream candidate Former disposition: `upstream-pr`.

Extends `executionWorkspacePolicy.defaultIssueExecutionPolicy` (APP-107, APP-290): aligns project default policy validation/normalization with `issueExecutionPolicySchema` (accepting full policy fields with `.strict()`), preserves all portable default-policy settings across company export/import (omitting non-portable `monitor` timestamps and company-scoped `authorizationPolicy.trustBoundary` IDs with warnings), restricts explicit `executionPolicy: null` opt-out to board users so non-board agents cannot create ungated issues in review-gated projects, and initializes stage 0 via `applyIssueExecutionPolicyTransition` when an issue with execution stages is created directly in `in_review`. No schema change

# Execution Policy: Review & Approval Workflows

Paperclip's execution policy system ensures tasks are completed with the right level of oversight. Instead of relying on agents to remember to hand off work for review, the **runtime enforces** review and approval stages automatically.

## Overview

An execution policy is an optional structured object on any issue that defines what must happen after the executor finishes their work. It supports three layers of enforcement:

| Layer | Purpose | Scope |
|---|---|---|
| **Comment required** | Every agent run must post a comment back to the issue | Runtime invariant (always on) |
| **Review stage** | A reviewer checks quality/correctness and can request changes | Per-issue, optional |
| **Approval stage** | A manager/stakeholder gives final sign-off | Per-issue, optional |

These layers compose. An issue can have review only, approval only, both in sequence, or neither (just the comment-required backstop).

## Data Model

### Execution Policy (issue field: `executionPolicy`)

```ts
interface IssueExecutionPolicy {
  mode: "normal" | "auto";
  commentRequired: boolean;       // always true, enforced by runtime
  stages: IssueExecutionStage[];  // ordered list of review/approval stages
}

interface IssueExecutionStage {
  id: string;                                 // auto-generated UUID
  type: "review" | "approval";                // stage kind
  approvalsNeeded: 1;                         // multi-approval is not supported yet
  participants: IssueExecutionStageParticipant[];
}

interface IssueExecutionStageParticipant {
  id: string;
  type: "agent" | "user";
  agentId?: string | null;    // set when type is "agent"
  userId?: string | null;     // set when type is "user"
}
```

Participants can be either agents or board users. Each stage can have multiple participants; the runtime selects the first eligible participant, preferring any explicitly requested assignee while excluding the original executor.

### Execution State (issue field: `executionState`)

Tracks where the issue currently sits in its policy workflow:

```ts
interface IssueExecutionState {
  status: "idle" | "pending" | "changes_requested" | "completed";
  currentStageId: string | null;
  currentStageIndex: number | null;
  currentStageType: "review" | "approval" | null;
  currentParticipant: IssueExecutionStagePrincipal | null;
  returnAssignee: IssueExecutionStagePrincipal | null;
  completedStageIds: string[];
  lastDecisionId: string | null;
  lastDecisionOutcome: "approved" | "changes_requested" | null;
}
```

### Execution Decisions (table: `issue_execution_decisions`)

An audit trail of every review/approval action:

```ts
interface IssueExecutionDecision {
  id: string;
  companyId: string;
  issueId: string;
  stageId: string;
  stageType: "review" | "approval";
  actorAgentId: string | null;
  actorUserId: string | null;
  outcome: "approved" | "changes_requested";
  body: string;              // required comment explaining the decision
  createdByRunId: string | null;
  createdAt: Date;
}
```

A decision is never rewritten. If an approval was recorded without a `Reviewed-SHA:` line, its own actor can attest the SHA later with `POST /api/issues/:issueId/execution-decisions/:decisionId/reviewed-sha`. The attestation is the decision's `issue.execution_decision_amended` activity row; see `doc/plugins/PLUGIN_SPEC.md` §16.3.

## Workflow

### Happy Path: Review + Approval

```
┌──────────┐    executor     ┌───────────┐   reviewer    ┌───────────┐   approver    ┌──────┐
│  todo     │───completes───▶│ in_review  │───approves───▶│ in_review │───approves───▶│ done │
│ (Coder)  │    work         │ (QA)      │               │ (CTO)     │               │      │
└──────────┘                 └───────────┘               └───────────┘               └──────┘
```

1. **Issue created** with `executionPolicy` specifying a review stage (e.g., QA) and an approval stage (e.g., CTO).
2. **Executor works** on the issue in `in_progress` status.
3. **Executor transitions to `done`** — the runtime intercepts this:
   - Status changes to `in_review` (not `done`)
   - Issue is reassigned to the first reviewer
   - `executionState` enters `pending` on the review stage
4. **Reviewer reviews** and transitions to `done` with a comment:
   - A decision record is created: `{ outcome: "approved" }`
   - Issue stays `in_review`, reassigned to the approver
   - `executionState` advances to the approval stage
5. **Approver approves** and transitions to `done` with a comment:
   - A decision record is created: `{ outcome: "approved" }`
   - `executionState.status` becomes `completed`
   - Issue reaches actual `done` status, because the executor marked the work complete in step 3

### Review Before Delivery Is Done

An executor that still has delivery left after review (merge, release, rollout,
verification) hands off with `in_review` instead of `done`. The runtime routes
the issue through the same stages, but approving the **final** stage does not
close it:

- `executionState.status` becomes `completed` and the decision is recorded as usual
- Status changes to `in_progress` and the issue is reassigned to the executor (`returnAssignee`), who is woken (`issue_assigned` with an `executionStage` of `wakeRole: "executor"`, `lastDecisionOutcome: "approved"`)
- The executor finishes delivery and transitions to `done`; the completed review is not run again

`executionState.completionRequested` records which hand-off started the current
review cycle (`true` for `done`, `false` for `in_review`). It is recomputed on
every resubmission after changes requested. A state written before the field
existed counts as `false`, so the issue goes back to its executor rather than
closing early.

### Changes Requested Flow

```
┌───────────┐   reviewer requests   ┌─────────────┐   executor    ┌───────────┐
│ in_review  │───changes────────────▶│ in_progress  │───resubmits──▶│ in_review │
│ (QA)      │                       │ (Coder)      │               │ (QA)      │
└───────────┘                       └──────────────┘               └───────────┘
```

1. **Reviewer requests changes** by transitioning to any status other than `done` (typically `in_progress`), with a comment explaining what needs to change.
2. Runtime automatically:
   - Sets status to `in_progress`
   - Reassigns to the original executor (stored in `returnAssignee`)
   - Sets `executionState.status` to `changes_requested`
3. **Executor makes changes** and transitions to `done` again.
4. Runtime routes back to the **same review stage** (not the beginning), with the same reviewer.
5. This loop continues until the reviewer approves.

### Policy Variants

**Review only** (no approval stage):
```json
{
  "stages": [
    { "type": "review", "participants": [{ "type": "agent", "agentId": "qa-agent-id" }] }
  ]
}
```
Executor finishes → reviewer approves → done.

**Approval only** (no review stage):
```json
{
  "stages": [
    { "type": "approval", "participants": [{ "type": "user", "userId": "manager-user-id" }] }
  ]
}
```
Executor finishes → approver signs off → done.

**Multiple reviewers/approvers:**
Each stage supports multiple participants. The runtime selects one to act, excluding the original executor to prevent self-review.

## Comment Required Backstop

Independent of review stages, every issue-bound agent run must leave a comment. This is enforced at the runtime level:

1. **Run completes** — runtime checks if the agent posted a comment for this run.
2. **If no comment**: `issueCommentStatus` is set to `retry_queued`, and the agent is woken once more with reason `missing_issue_comment`.
3. **If still no comment after retry**: `issueCommentStatus` is set to `retry_exhausted`. No further retries. The failure is recorded.
4. **If comment posted**: `issueCommentStatus` is set to `satisfied` and linked to the comment ID.

This prevents silent completions where an agent finishes work but leaves no trace of what happened.

### Run-level tracking fields

| Field | Description |
|---|---|
| `issueCommentStatus` | `satisfied`, `retry_queued`, or `retry_exhausted` |
| `issueCommentSatisfiedByCommentId` | Links to the comment that fulfilled the requirement |
| `issueCommentRetryQueuedAt` | Timestamp when the retry wake was scheduled |

## Access Control

- Only the **active reviewer/approver** (the `currentParticipant` in execution state) can advance or reject the current stage.
- Non-participants who attempt to transition the issue receive a `422 Unprocessable Entity` error.
- Both approvals and change requests **require a comment** — empty or whitespace-only comments are rejected.
- The decision comment must be included in the same `PATCH /api/issues/{issueId}` request that changes the status. A prior `POST /api/issues/{issueId}/comments` entry remains normal discussion and does not satisfy the review/approval decision guard.

## API Usage

### Recording review or approval decisions

```bash
PATCH /api/issues/{issueId}
{ "status": "done", "comment": "Reviewer decision: approve - implementation and tests look good." }
```

To request changes, send the target non-`done` status and the explanation together:

```bash
PATCH /api/issues/{issueId}
{ "status": "in_progress", "comment": "Reviewer decision: request changes - cover the retry edge case." }
```

Do not split a decision into `POST /comments` followed by a status-only `PATCH`; the runtime only records the decision from the `comment` field on the same status update.

### Setting an execution policy on issue creation

```bash
POST /api/companies/{companyId}/issues
{
  "title": "Implement feature X",
  "assigneeAgentId": "coder-agent-id",
  "executionPolicy": {
    "mode": "normal",
    "commentRequired": true,
    "stages": [
      {
        "type": "review",
        "participants": [
          { "type": "agent", "agentId": "qa-agent-id" }
        ]
      },
      {
        "type": "approval",
        "participants": [
          { "type": "user", "userId": "cto-user-id" }
        ]
      }
    ]
  }
}
```

Stage IDs and participant IDs are auto-generated if omitted. Duplicate participants within a stage are automatically deduplicated. Stages with no valid participants are removed. If no valid stages remain, the policy is set to `null`.

### Project default stages

A project can declare stages that every issue created in it starts with, so
review holds by construction instead of each author remembering to add it.
They live in the project's `executionWorkspacePolicy`, next to its other
project-level policy:

```bash
PATCH /api/projects/{projectId}
{
  "executionWorkspacePolicy": {
    "enabled": true,
    "defaultIssueExecutionPolicy": {
      "stages": [
        { "type": "review", "participants": [{ "type": "agent", "agentId": "reviewer-agent-id" }] }
      ]
    }
  }
}
```

- The server adds these stages to an issue at creation, on every creation path
  (API, sub-issues, routines, plugins), when the issue declares no stages of
  its own. An issue created with its own `stages` keeps them; its other policy
  fields (monitor, review limit, authorization) are kept either way.
- They apply whether or not isolated workspaces are enabled.
- Each issue gets fresh stage and participant ids.
- Agent participants must belong to the project's company.
- `executionWorkspacePolicy` is replaced as a whole on update, so send the
  current policy with the change; omit `defaultIssueExecutionPolicy` (or set it
  to `null`) to remove the default. Existing issues are not changed.
- Board users can create an issue without them (a release or verification step,
  say) by sending `"executionPolicy": null` explicitly on create; omitting the
  field applies the default. Non-board agents always inherit the project's
  default stages even if they pass `"executionPolicy": null`. Removing stages
  later by updating the issue's `executionPolicy` works too.

In a company package, declare it in the project's `executionWorkspacePolicy`
in `.paperclip.yaml`, naming agents by slug; the import resolves each slug in
the target company:

```yaml
projects:
  my-project:
    executionWorkspacePolicy:
      enabled: true
      defaultIssueExecutionPolicy:
        stages:
          - type: review
            participants:
              - agentSlug: code-reviewer
```

Export writes the same form and preserves portable policy settings (`mode`,
`commentRequired`, `maxReviewRounds`, `requiredQualityReview`, `reviewPreset`,
and portable `authorizationPolicy` fields). User participants, scheduled
`monitor` timestamps, and company-scoped `authorizationPolicy.trustBoundary`
entity IDs are not portable and are omitted with a warning.

### Updating execution policy on an existing issue

```bash
PATCH /api/issues/{issueId}
{
  "executionPolicy": { ... }
}
```

If the policy is removed (`null`) while a review is in progress, the execution state is cleared and the issue is returned to the original executor.

### Stage provenance, Board approval guard, and CTO stage removal

- **Server-recorded provenance (`addedBy`)**: Every newly added stage records `addedBy: { type: "agent" | "user" | "plugin", id }` server-side from the authenticated actor. Existing preserved stages keep their stored `addedBy`, and any client-supplied `addedBy` is ignored so agents cannot forge plugin or user provenance. Stages applied by `defaultIssueExecutionPolicy` or predating provenance tracking have no `addedBy` and fail closed for CTO removal (board users can still remove them).
- **Agent Board approval stage guard (`422 board_approval_stage_not_allowed`)**: Agents cannot directly add a new `approval` stage with `user` participants on create or `PATCH`. Either let `paperclip-plugin-github` add the Board stage automatically for sensitive paths, or set `boardDecisionRef` on the stage to the ID of an `approved` approval in the same company. Invalid, foreign-company, or unapproved `boardDecisionRef` values return `422 invalid_board_decision_ref`. Board users, plugin actors, and project `defaultIssueExecutionPolicy` stages are unaffected.
- **CTO removal of misrouted stages (`issue.execution_policy_stage_waived`)**: Agents cannot drop unsatisfied stages (`422 execution_policy_stages_protected`), except that a company CTO agent (`role: "cto"`) may drop them in a `PATCH` that includes a non-empty `comment` when every removed unsatisfied stage is either:
  - a `review` stage with `requireReviewedSha: true` on an issue with no attached pull request, or
  - a Board `approval` stage (`user` participants) with `addedBy.type === "agent"` and no `boardDecisionRef` (allowed even if the issue has an attached pull request).

  Refusals return `422 execution_policy_stages_protected` with `details.reason` set to `not_cto`, `reason_required`, `stage_not_sha_review`, `stage_not_agent_added` (for user-, plugin-, project-default-, unknown-provenance, or `boardDecisionRef`-carrying stages), or `has_pull_request`. Accepted waivers log `issue.execution_policy_stage_waived` with `stageIds`, `stages` (`id`, `type`, `addedBy`), `commentId`, and `reason`.

### Advancing a stage (reviewer/approver approves)

The active reviewer or approver transitions the issue to `done` with a comment. On the final stage this closes the issue only when the executor marked the work `done`; otherwise the issue returns to the executor in `in_progress` (see [Review Before Delivery Is Done](#review-before-delivery-is-done)):

```bash
PATCH /api/issues/{issueId}
{
  "status": "done",
  "comment": "Reviewed — implementation looks correct, tests pass."
}
```

The runtime determines whether this completes the workflow or advances to the next stage.

### Requesting changes

The active reviewer transitions to any non-`done` status with a comment:

```bash
PATCH /api/issues/{issueId}
{
  "status": "in_progress",
  "comment": "Button alignment is off on mobile. Please fix the flex container."
}
```

The runtime reassigns to the original executor automatically.

## UI

### New Issue Dialog

When creating a new issue, **Reviewer** and **Approver** buttons appear alongside the assignee selector. Clicking either opens a participant picker with:
- "No reviewer" / "No approver" (to clear)
- "Me" (current user)
- Full list of agents and board users

Selections build the `executionPolicy.stages` array automatically.

### Issue Properties Pane

For existing issues, the properties panel shows editable **Reviewer** and **Approver** fields. Multiple participants can be added per stage. Changes persist to the issue's `executionPolicy` via the API.

## Design Principles

1. **Runtime-enforced, not prompt-dependent.** Agents don't need to remember to hand off work. The runtime intercepts status transitions and routes accordingly.
2. **Iterative, not terminal.** Review is a loop (request changes → revise → re-review), not a one-shot gate. The system returns to the same stage on re-submission.
3. **Flexible roles.** Participants can be agents or users. Not every organization has "QA" — the reviewer/approver pattern is generic enough for peer review, manager sign-off, compliance checks, or any multi-party workflow.
4. **Auditable.** Every decision is recorded with actor, outcome, comment, and run ID. The full review history is queryable per issue.
5. **Single execution invariant preserved.** Review wakes and comment retries respect the existing constraint that only one agent run can be active per issue at a time.

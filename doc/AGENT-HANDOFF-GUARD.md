# Agent hand-off guard

A user's inbox should hold only steps that need a human. Rerunning a CI check
or retrying a release is the job of the agent that owns the step, so the
server refuses an agent's attempt to hand one to a user.

## What is checked

When an **agent** actor:

- creates an issue with `assigneeUserId` (`POST /api/companies/:companyId/issues`,
  `POST /api/issues/:id/children`, accepted plan decompositions), or
- reassigns an issue to a user (`PATCH /api/issues/:id` with a new
  `assigneeUserId`),

the server matches the issue's title and description (after the update) against
the deny patterns. On a match the request fails with HTTP 422:

```json
{
  "error": "Agents cannot hand a CI rerun or release retry to a user (…). …",
  "details": {
    "code": "agent_handoff_ci_rerun_refused",
    "field": "title",
    "matchedText": "Re-run the failed check",
    "pattern": "…",
    "ownerRole": "Engineer",
    "howTo": "Re-run a check (board-handoff / delivery-chain skill)"
  }
}
```

The message names the owner (the Engineer for a PR check, the Release Manager
for a release), points to the "Re-run a check" how-to, and says to open a
blocking issue for the CTO when the agent truly cannot rerun it.

Board and user actors are never affected. Moves made by an issue's execution
policy (review and approval stages) are not agent hand-offs and are not
checked. Comments and edits to an issue that is already assigned to a user are
not checked.

## Patterns

The defaults (`DEFAULT_AGENT_HANDOFF_DENY_PATTERNS` in
`packages/shared/src/agent-handoff-guard.ts`) match, case-insensitively:

- the slash commands `/retest`, `/ok-to-test` and `/test <name>`;
- "re-run"/"rerun", "retry" or "re-trigger" within one sentence and 60
  characters of "check", "CI", "pipeline", "PipelineRun", "workflow" or
  "release", in either order (past tenses such as "retriggered" are reports,
  not requests, and don't match);
- "rerequest".

Operators replace the list with the Instance → General setting
`agentHandoffDenyPatterns` (JavaScript regular expression sources):

```sh
curl -X PATCH "$PAPERCLIP_API_URL/api/instance/settings/general" \
  -H 'Content-Type: application/json' \
  -d '{"agentHandoffDenyPatterns": ["\\bkick the build\\b"]}'
```

An absent value or `null` uses the defaults, and `[]` turns the guard off. An
invalid regular expression is rejected on write. If the settings cannot be
read, the server uses the defaults.

# Mandatory structured review decisions for execution-policy gated issues (`decision: "approve" | "request_changes"`, DB stage-satisfaction invariant)

- Branch: `fix/mandatory-structured-review-decisions`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic review contract

Agents could close or complete a review-gated issue (via self-review auto-skip, stale `executionState.status = "completed"` with `lastDecisionId = null`, or stripping `executionPolicy.stages`) without a recorded `approved` row in `issue_execution_decisions` for the current review cycle, leaving GitHub approval gates stuck on an earlier `changes_requested` failure. `PATCH /api/issues/:id` now accepts an explicit structured `decision` (`"approve"` or `"request_changes"`), rejects non-board attempts to transition gated issues to `done` / `completed` or remove unsatisfied stages without recorded `approved` rows after any `changes_requested`, rejects non-decision status patches out of active pending stages while keeping board overrides and monitor scheduling intact, and preserves `lastDecisionOutcome = "changes_requested"` on escalated review rounds. No schema change

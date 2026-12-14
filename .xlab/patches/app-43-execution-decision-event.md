# Plugin event and SDK read for execution-policy stage decisions, with reviewed SHA (`issue.execution_decision.recorded`, `ctx.issues.listExecutionDecisions`)

- Branch: `feat/APP-43-execution-decision-event`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic execution decision event

Review and approval stage decisions were visible to plugins only through a generic `issue.updated`, and nothing recorded which commit was reviewed, so a plugin (the GitHub approval gate) could not act on a Code Reviewer's approval of an exact commit. Each decision now writes an `issue.execution_decision_recorded` activity that reaches plugins as a typed event, `ctx.issues.listExecutionDecisions` (`issues.read`, company-scoped) reads them, and both carry `reviewedSha`, parsed from a `Reviewed-SHA: <40 hex>` line of the decision body by `parseReviewedSha` in `@paperclipai/shared`. No schema change

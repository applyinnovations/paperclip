# Project default execution policy enforcement, full policy validation, portability, and `in_review` create stage init

- Branch: `feat/project-default-execution-policy`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic project setting

Extends `executionWorkspacePolicy.defaultIssueExecutionPolicy` (APP-107, APP-290): aligns project default policy validation/normalization with `issueExecutionPolicySchema` (accepting full policy fields with `.strict()`), preserves all portable default-policy settings across company export/import (omitting non-portable `monitor` timestamps and company-scoped `authorizationPolicy.trustBoundary` IDs with warnings), restricts explicit `executionPolicy: null` opt-out to board users so non-board agents cannot create ungated issues in review-gated projects, and initializes stage 0 via `applyIssueExecutionPolicyTransition` when an issue with execution stages is created directly in `in_review`. No schema change

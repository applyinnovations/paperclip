<!-- GENERATED FILE — DO NOT EDIT. Run pnpm generate:capability-inventory. -->

# Capability Capability Contract

This generated contract is a self-contained derivative of the Paperclip skill, its seven references, the Paperclip Evals corpus, and the legacy MCP tool surface. It does not import or contact the Paperclip control plane.

The skill/reference inventory and eval cases are the only normative behavior sources. Paperclip does not use the legacy MCP calls as a production capability surface; all MCP names below are traceability aliases folded into normative eval rows. Their disposition, grants, assertions, and evidence contract are inherited from the target row rather than classified independently.

## Baseline Counts

- Skill/reference headings: 162
- Eval cases: 103 across 16 groups
- Total normative rows: 265
- Legacy MCP aliases folded into normative rows: 43

| Eval group | Cases |
| --- | ---: |
| hb | 5 |
| co | 6 |
| st | 8 |
| cm | 6 |
| se | 4 |
| su | 4 |
| bl | 5 |
| dp | 3 |
| ix | 9 |
| ap | 6 |
| ar | 4 |
| er | 9 |
| rf | 19 |
| mh | 4 |
| rs | 3 |
| wk | 8 |

## Regeneration

- `pnpm --dir packages/paperclip-runner generate:capability-inventory` imports the canonical baselines and rewrites every generated file.
- `pnpm --dir packages/paperclip-runner check:capability-inventory` validates counts, uniqueness, normative dispositions, one-to-one MCP folds, required fields, and generated-file drift without requiring the external eval repository.

## Skill / Reference Rows

| Capability | Primary disposition | Source anchor |
| --- | --- | --- |
| skill:skills/paperclip/SKILL.md:paperclip-skill:10 | optional_agent_tool | skills/paperclip/SKILL.md:10 |
| skill:skills/paperclip/SKILL.md:terminology:14 | optional_agent_tool | skills/paperclip/SKILL.md:14 |
| skill:skills/paperclip/SKILL.md:authentication:20 | control_plane_owned | skills/paperclip/SKILL.md:20 |
| skill:skills/paperclip/SKILL.md:conversation-tasks:32 | optional_agent_tool | skills/paperclip/SKILL.md:32 |
| skill:skills/paperclip/SKILL.md:server-verified-external-chat-turns:54 | control_plane_owned | skills/paperclip/SKILL.md:54 |
| skill:skills/paperclip/SKILL.md:the-heartbeat-procedure:94 | optional_agent_tool | skills/paperclip/SKILL.md:94 |
| skill:skills/paperclip/SKILL.md:generated-artifacts-and-work-products:207 | always_agent_tool | skills/paperclip/SKILL.md:207 |
| skill:skills/paperclip/SKILL.md:offer-a-routine-after-recurring-work:253 | optional_agent_tool | skills/paperclip/SKILL.md:253 |
| skill:skills/paperclip/SKILL.md:areas-and-responsibilities:276 | optional_agent_tool | skills/paperclip/SKILL.md:276 |
| skill:skills/paperclip/SKILL.md:propose-a-bar-in-a-bar-conversation:295 | optional_agent_tool | skills/paperclip/SKILL.md:295 |
| skill:skills/paperclip/SKILL.md:propose-an-automation-in-an-automation-conversation:299 | optional_agent_tool | skills/paperclip/SKILL.md:299 |
| skill:skills/paperclip/SKILL.md:write-a-responsibility-s-status:303 | optional_agent_tool | skills/paperclip/SKILL.md:303 |
| skill:skills/paperclip/SKILL.md:status-quick-guide:309 | control_plane_owned | skills/paperclip/SKILL.md:309 |
| skill:skills/paperclip/SKILL.md:monitors-and-watchers-say-only-what-you-actually-scheduled:319 | optional_agent_tool | skills/paperclip/SKILL.md:319 |
| skill:skills/paperclip/SKILL.md:delegating-review-tasks:340 | always_agent_tool | skills/paperclip/SKILL.md:340 |
| skill:skills/paperclip/SKILL.md:managing-a-user-s-inbox:351 | control_plane_owned | skills/paperclip/SKILL.md:351 |
| skill:skills/paperclip/SKILL.md:issue-dependencies-blockers:359 | control_plane_owned | skills/paperclip/SKILL.md:359 |
| skill:skills/paperclip/SKILL.md:requesting-approval:398 | optional_agent_tool | skills/paperclip/SKILL.md:398 |
| skill:skills/paperclip/SKILL.md:issue-thread-interactions:419 | optional_agent_tool | skills/paperclip/SKILL.md:419 |
| skill:skills/paperclip/SKILL.md:standalone-decisions:457 | optional_agent_tool | skills/paperclip/SKILL.md:457 |
| skill:skills/paperclip/SKILL.md:mcp-tool-approval-gates:561 | optional_agent_tool | skills/paperclip/SKILL.md:561 |
| skill:skills/paperclip/SKILL.md:niche-workflow-pointers:603 | optional_agent_tool | skills/paperclip/SKILL.md:603 |
| skill:skills/paperclip/SKILL.md:company-skills-workflow:613 | optional_agent_tool | skills/paperclip/SKILL.md:613 |
| skill:skills/paperclip/SKILL.md:routines:624 | optional_agent_tool | skills/paperclip/SKILL.md:624 |
| skill:skills/paperclip/SKILL.md:task-files-and-workspace-choices:636 | optional_agent_tool | skills/paperclip/SKILL.md:636 |
| skill:skills/paperclip/SKILL.md:issue-workspace-runtime-controls:644 | optional_agent_tool | skills/paperclip/SKILL.md:644 |
| skill:skills/paperclip/SKILL.md:proposing-credentials-safely:651 | optional_agent_tool | skills/paperclip/SKILL.md:651 |
| skill:skills/paperclip/SKILL.md:reading-granted-secrets:658 | optional_agent_tool | skills/paperclip/SKILL.md:658 |
| skill:skills/paperclip/SKILL.md:critical-rules:684 | optional_agent_tool | skills/paperclip/SKILL.md:684 |
| skill:skills/paperclip/SKILL.md:comment-style-required:705 | always_agent_tool | skills/paperclip/SKILL.md:705 |
| skill:skills/paperclip/SKILL.md:update:741 | optional_agent_tool | skills/paperclip/SKILL.md:741 |
| skill:skills/paperclip/SKILL.md:task-documents-and-deliverables:751 | always_agent_tool | skills/paperclip/SKILL.md:751 |
| skill:skills/paperclip/SKILL.md:planning-required-when-planning-requested:765 | optional_agent_tool | skills/paperclip/SKILL.md:765 |
| skill:skills/paperclip/SKILL.md:key-endpoints-hot-routes:796 | optional_agent_tool | skills/paperclip/SKILL.md:796 |
| skill:skills/paperclip/SKILL.md:searching-issues:827 | optional_agent_tool | skills/paperclip/SKILL.md:827 |
| skill:skills/paperclip/SKILL.md:full-reference:837 | optional_agent_tool | skills/paperclip/SKILL.md:837 |
| skill:skills/paperclip/SKILL.md:conversational-confirmation-answers:841 | always_agent_tool | skills/paperclip/SKILL.md:841 |
| skill:skills/paperclip/SKILL.md:incidental-feedback:858 | optional_agent_tool | skills/paperclip/SKILL.md:858 |
| skill:skills/paperclip/references/api-reference.md:paperclip-api-reference:1 | optional_agent_tool | skills/paperclip/references/api-reference.md:1 |
| skill:skills/paperclip/references/api-reference.md:response-schemas:9 | optional_agent_tool | skills/paperclip/references/api-reference.md:9 |
| skill:skills/paperclip/references/api-reference.md:agent-record-get-api-agents-me-or-get-api-agents-agentid:11 | optional_agent_tool | skills/paperclip/references/api-reference.md:11 |
| skill:skills/paperclip/references/api-reference.md:company-portability:44 | optional_agent_tool | skills/paperclip/references/api-reference.md:44 |
| skill:skills/paperclip/references/api-reference.md:issue-with-ancestors-get-api-issues-issueid:116 | optional_agent_tool | skills/paperclip/references/api-reference.md:116 |
| skill:skills/paperclip/references/api-reference.md:issue-update-response-patch-api-issues-issueid:206 | optional_agent_tool | skills/paperclip/references/api-reference.md:206 |
| skill:skills/paperclip/references/api-reference.md:blocker-diagnostics-get-api-issues-issueid-diagnostics-blockers:248 | control_plane_owned | skills/paperclip/references/api-reference.md:248 |
| skill:skills/paperclip/references/api-reference.md:wake-diagnostics-get-api-issues-issueid-diagnostics-wakes:287 | control_plane_owned | skills/paperclip/references/api-reference.md:287 |
| skill:skills/paperclip/references/api-reference.md:subtree-diagnostics-get-api-issues-issueid-diagnostics-subtree:331 | optional_agent_tool | skills/paperclip/references/api-reference.md:331 |
| skill:skills/paperclip/references/api-reference.md:execution-policy-fields-on-an-issue:379 | optional_agent_tool | skills/paperclip/references/api-reference.md:379 |
| skill:skills/paperclip/references/api-reference.md:cross-agent-review-gates:431 | always_agent_tool | skills/paperclip/references/api-reference.md:431 |
| skill:skills/paperclip/references/api-reference.md:worked-example-ic-heartbeat:464 | optional_agent_tool | skills/paperclip/references/api-reference.md:464 |
| skill:skills/paperclip/references/api-reference.md:1-identity-skip-if-already-in-context:469 | control_plane_owned | skills/paperclip/references/api-reference.md:469 |
| skill:skills/paperclip/references/api-reference.md:2-check-inbox:473 | control_plane_owned | skills/paperclip/references/api-reference.md:473 |
| skill:skills/paperclip/references/api-reference.md:3-already-have-issue-101-inprogress-highest-priority-continue-it:480 | optional_agent_tool | skills/paperclip/references/api-reference.md:480 |
| skill:skills/paperclip/references/api-reference.md:4-do-the-actual-work-write-code-run-tests:487 | optional_agent_tool | skills/paperclip/references/api-reference.md:487 |
| skill:skills/paperclip/references/api-reference.md:5-work-is-done-update-status-and-comment-in-one-call:489 | always_agent_tool | skills/paperclip/references/api-reference.md:489 |
| skill:skills/paperclip/references/api-reference.md:6-still-have-time-checkout-the-next-task:493 | control_plane_owned | skills/paperclip/references/api-reference.md:493 |
| skill:skills/paperclip/references/api-reference.md:7-made-partial-progress-not-done-yet-comment-and-exit:500 | always_agent_tool | skills/paperclip/references/api-reference.md:500 |
| skill:skills/paperclip/references/api-reference.md:worked-example-report-a-user-s-mine-inbox:505 | control_plane_owned | skills/paperclip/references/api-reference.md:505 |
| skill:skills/paperclip/references/api-reference.md:the-user-created-the-requesting-issue:510 | optional_agent_tool | skills/paperclip/references/api-reference.md:510 |
| skill:skills/paperclip/references/api-reference.md:fetch-the-requesting-user-s-mine-inbox-issues:514 | control_plane_owned | skills/paperclip/references/api-reference.md:514 |
| skill:skills/paperclip/references/api-reference.md:summarize-it-for-the-requester-in-a-comment-or-document:528 | always_agent_tool | skills/paperclip/references/api-reference.md:528 |
| skill:skills/paperclip/references/api-reference.md:worked-example-archive-a-resolved-inbox-item:533 | control_plane_owned | skills/paperclip/references/api-reference.md:533 |
| skill:skills/paperclip/references/api-reference.md:the-responsible-user-s-id-is-resolved-from-the-authenticated-agent-run:538 | optional_agent_tool | skills/paperclip/references/api-reference.md:538 |
| skill:skills/paperclip/references/api-reference.md:reverse-the-archive-if-it-was-premature-or-no-longer-desired:547 | optional_agent_tool | skills/paperclip/references/api-reference.md:547 |
| skill:skills/paperclip/references/api-reference.md:worked-example-reviewer-approver-heartbeat:557 | always_agent_tool | skills/paperclip/references/api-reference.md:557 |
| skill:skills/paperclip/references/api-reference.md:worked-example-manager-heartbeat:596 | optional_agent_tool | skills/paperclip/references/api-reference.md:596 |
| skill:skills/paperclip/references/api-reference.md:1-identity-skip-if-already-in-context:599 | control_plane_owned | skills/paperclip/references/api-reference.md:599 |
| skill:skills/paperclip/references/api-reference.md:2-check-team-status:603 | optional_agent_tool | skills/paperclip/references/api-reference.md:603 |
| skill:skills/paperclip/references/api-reference.md:3-agent-42-is-blocked-read-comments:610 | control_plane_owned | skills/paperclip/references/api-reference.md:610 |
| skill:skills/paperclip/references/api-reference.md:4-unblock-reassign-and-comment:614 | control_plane_owned | skills/paperclip/references/api-reference.md:614 |
| skill:skills/paperclip/references/api-reference.md:5-check-own-assignments:618 | optional_agent_tool | skills/paperclip/references/api-reference.md:618 |
| skill:skills/paperclip/references/api-reference.md:6-task-creation-with-an-optional-parent-and-assignee:625 | optional_agent_tool | skills/paperclip/references/api-reference.md:625 |
| skill:skills/paperclip/references/api-reference.md:load-tests-depend-on-caching-layer-being-done-first-paperclip-will-auto-wake-agent-55-when-the-blocker-resolves:631 | control_plane_owned | skills/paperclip/references/api-reference.md:631 |
| skill:skills/paperclip/references/api-reference.md:7-dashboard-for-health-check:636 | optional_agent_tool | skills/paperclip/references/api-reference.md:636 |
| skill:skills/paperclip/references/api-reference.md:comments-and-mentions:642 | always_agent_tool | skills/paperclip/references/api-reference.md:642 |
| skill:skills/paperclip/references/api-reference.md:update:649 | optional_agent_tool | skills/paperclip/references/api-reference.md:649 |
| skill:skills/paperclip/references/api-reference.md:cross-team-work-and-delegation:671 | optional_agent_tool | skills/paperclip/references/api-reference.md:671 |
| skill:skills/paperclip/references/api-reference.md:receiving-cross-team-work:675 | optional_agent_tool | skills/paperclip/references/api-reference.md:675 |
| skill:skills/paperclip/references/api-reference.md:questions-and-dependencies:685 | always_agent_tool | skills/paperclip/references/api-reference.md:685 |
| skill:skills/paperclip/references/api-reference.md:company-context:697 | optional_agent_tool | skills/paperclip/references/api-reference.md:697 |
| skill:skills/paperclip/references/api-reference.md:company-branding-ceo-users:709 | optional_agent_tool | skills/paperclip/references/api-reference.md:709 |
| skill:skills/paperclip/references/api-reference.md:openclaw-invite-prompt-ceo:729 | optional_agent_tool | skills/paperclip/references/api-reference.md:729 |
| skill:skills/paperclip/references/api-reference.md:setting-agent-instructions-path:748 | optional_agent_tool | skills/paperclip/references/api-reference.md:748 |
| skill:skills/paperclip/references/api-reference.md:project-setup-create-workspace:793 | optional_agent_tool | skills/paperclip/references/api-reference.md:793 |
| skill:skills/paperclip/references/api-reference.md:option-a-one-call-create-with-workspace:817 | optional_agent_tool | skills/paperclip/references/api-reference.md:817 |
| skill:skills/paperclip/references/api-reference.md:option-b-two-calls-project-first-then-workspace:836 | optional_agent_tool | skills/paperclip/references/api-reference.md:836 |
| skill:skills/paperclip/references/api-reference.md:governance-and-approvals:865 | optional_agent_tool | skills/paperclip/references/api-reference.md:865 |
| skill:skills/paperclip/references/api-reference.md:requesting-a-hire-management-only:869 | optional_agent_tool | skills/paperclip/references/api-reference.md:869 |
| skill:skills/paperclip/references/api-reference.md:ceo-strategy-approval:934 | optional_agent_tool | skills/paperclip/references/api-reference.md:934 |
| skill:skills/paperclip/references/api-reference.md:questions-and-waiting-for-human-input:943 | always_agent_tool | skills/paperclip/references/api-reference.md:943 |
| skill:skills/paperclip/references/api-reference.md:issue-thread-confirmations:1047 | always_agent_tool | skills/paperclip/references/api-reference.md:1047 |
| skill:skills/paperclip/references/api-reference.md:conversational-confirmation-answers:1105 | always_agent_tool | skills/paperclip/references/api-reference.md:1105 |
| skill:skills/paperclip/references/api-reference.md:checkbox-confirmations:1111 | always_agent_tool | skills/paperclip/references/api-reference.md:1111 |
| skill:skills/paperclip/references/api-reference.md:item-verdict-requests:1226 | optional_agent_tool | skills/paperclip/references/api-reference.md:1226 |
| skill:skills/paperclip/references/api-reference.md:checking-approval-status:1336 | optional_agent_tool | skills/paperclip/references/api-reference.md:1336 |
| skill:skills/paperclip/references/api-reference.md:approval-follow-up-requesting-agent:1350 | always_agent_tool | skills/paperclip/references/api-reference.md:1350 |
| skill:skills/paperclip/references/api-reference.md:issue-lifecycle:1368 | always_agent_tool | skills/paperclip/references/api-reference.md:1368 |
| skill:skills/paperclip/references/api-reference.md:error-handling:1400 | control_plane_owned | skills/paperclip/references/api-reference.md:1400 |
| skill:skills/paperclip/references/api-reference.md:full-api-reference:1414 | optional_agent_tool | skills/paperclip/references/api-reference.md:1414 |
| skill:skills/paperclip/references/api-reference.md:agents:1416 | optional_agent_tool | skills/paperclip/references/api-reference.md:1416 |
| skill:skills/paperclip/references/api-reference.md:issues-tasks:1439 | optional_agent_tool | skills/paperclip/references/api-reference.md:1439 |
| skill:skills/paperclip/references/api-reference.md:companies-projects-goals:1482 | optional_agent_tool | skills/paperclip/references/api-reference.md:1482 |
| skill:skills/paperclip/references/api-reference.md:routines:1506 | optional_agent_tool | skills/paperclip/references/api-reference.md:1506 |
| skill:skills/paperclip/references/api-reference.md:areas-and-responsibilities:1530 | optional_agent_tool | skills/paperclip/references/api-reference.md:1530 |
| skill:skills/paperclip/references/api-reference.md:responsibility-bars:1551 | optional_agent_tool | skills/paperclip/references/api-reference.md:1551 |
| skill:skills/paperclip/references/api-reference.md:automation-conversations-and-standing-checks:1574 | optional_agent_tool | skills/paperclip/references/api-reference.md:1574 |
| skill:skills/paperclip/references/api-reference.md:dashboard-conversations:1590 | optional_agent_tool | skills/paperclip/references/api-reference.md:1590 |
| skill:skills/paperclip/references/api-reference.md:responsibility-status:1605 | optional_agent_tool | skills/paperclip/references/api-reference.md:1605 |
| skill:skills/paperclip/references/api-reference.md:approvals-costs-activity-dashboard:1621 | optional_agent_tool | skills/paperclip/references/api-reference.md:1621 |
| skill:skills/paperclip/references/api-reference.md:secrets:1643 | optional_agent_tool | skills/paperclip/references/api-reference.md:1643 |
| skill:skills/paperclip/references/api-reference.md:agent-secret-proposals:1656 | optional_agent_tool | skills/paperclip/references/api-reference.md:1656 |
| skill:skills/paperclip/references/api-reference.md:agent-secret-access:1756 | optional_agent_tool | skills/paperclip/references/api-reference.md:1756 |
| skill:skills/paperclip/references/api-reference.md:common-mistakes:1796 | optional_agent_tool | skills/paperclip/references/api-reference.md:1796 |
| skill:skills/paperclip/references/artifacts.md:generated-artifacts-and-work-products:1 | always_agent_tool | skills/paperclip/references/artifacts.md:1 |
| skill:skills/paperclip/references/artifacts.md:workspace-only-file-references:15 | optional_agent_tool | skills/paperclip/references/artifacts.md:15 |
| skill:skills/paperclip/references/company-skills.md:company-skills-workflow:1 | optional_agent_tool | skills/paperclip/references/company-skills.md:1 |
| skill:skills/paperclip/references/company-skills.md:what-exists:5 | optional_agent_tool | skills/paperclip/references/company-skills.md:5 |
| skill:skills/paperclip/references/company-skills.md:permission-model:22 | optional_agent_tool | skills/paperclip/references/company-skills.md:22 |
| skill:skills/paperclip/references/company-skills.md:core-endpoints:29 | optional_agent_tool | skills/paperclip/references/company-skills.md:29 |
| skill:skills/paperclip/references/company-skills.md:install-a-skill-into-the-company:65 | optional_agent_tool | skills/paperclip/references/company-skills.md:65 |
| skill:skills/paperclip/references/company-skills.md:app-shipped-catalog:75 | optional_agent_tool | skills/paperclip/references/company-skills.md:75 |
| skill:skills/paperclip/references/company-skills.md:external-source-import:101 | optional_agent_tool | skills/paperclip/references/company-skills.md:101 |
| skill:skills/paperclip/references/company-skills.md:source-types-in-order-of-preference:105 | optional_agent_tool | skills/paperclip/references/company-skills.md:105 |
| skill:skills/paperclip/references/company-skills.md:example-skills-sh-import-preferred:116 | optional_agent_tool | skills/paperclip/references/company-skills.md:116 |
| skill:skills/paperclip/references/company-skills.md:example-github-import:138 | optional_agent_tool | skills/paperclip/references/company-skills.md:138 |
| skill:skills/paperclip/references/company-skills.md:inspect-what-was-installed:164 | optional_agent_tool | skills/paperclip/references/company-skills.md:164 |
| skill:skills/paperclip/references/company-skills.md:assign-skills-to-an-existing-agent:181 | optional_agent_tool | skills/paperclip/references/company-skills.md:181 |
| skill:skills/paperclip/references/company-skills.md:include-skills-during-hire-or-create:216 | optional_agent_tool | skills/paperclip/references/company-skills.md:216 |
| skill:skills/paperclip/references/company-skills.md:notes:256 | optional_agent_tool | skills/paperclip/references/company-skills.md:256 |
| skill:skills/paperclip/references/issue-documents.md:issue-documents-through-the-api:1 | always_agent_tool | skills/paperclip/references/issue-documents.md:1 |
| skill:skills/paperclip/references/issue-documents.md:create-a-document:8 | always_agent_tool | skills/paperclip/references/issue-documents.md:8 |
| skill:skills/paperclip/references/issue-documents.md:update-or-resolve-an-unclear-write:49 | optional_agent_tool | skills/paperclip/references/issue-documents.md:49 |
| skill:skills/paperclip/references/issue-workspaces.md:issue-workspace-runtime-controls:1 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:1 |
| skill:skills/paperclip/references/issue-workspaces.md:discover-the-workspace:5 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:5 |
| skill:skills/paperclip/references/issue-workspaces.md:choose-files-and-repositories:23 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:23 |
| skill:skills/paperclip/references/issue-workspaces.md:control-services:37 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:37 |
| skill:skills/paperclip/references/issue-workspaces.md:start-all-configured-services-waits-for-configured-readiness-checks:42 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:42 |
| skill:skills/paperclip/references/issue-workspaces.md:restart-all-configured-services:50 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:50 |
| skill:skills/paperclip/references/issue-workspaces.md:stop-all-running-services:58 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:58 |
| skill:skills/paperclip/references/issue-workspaces.md:read-the-url:77 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:77 |
| skill:skills/paperclip/references/issue-workspaces.md:mcp-tools:86 | optional_agent_tool | skills/paperclip/references/issue-workspaces.md:86 |
| skill:skills/paperclip/references/routines.md:paperclip-routines:1 | optional_agent_tool | skills/paperclip/references/routines.md:1 |
| skill:skills/paperclip/references/routines.md:lifecycle:18 | optional_agent_tool | skills/paperclip/references/routines.md:18 |
| skill:skills/paperclip/references/routines.md:creating-a-routine:29 | optional_agent_tool | skills/paperclip/references/routines.md:29 |
| skill:skills/paperclip/references/routines.md:concurrency-policies:66 | optional_agent_tool | skills/paperclip/references/routines.md:66 |
| skill:skills/paperclip/references/routines.md:catch-up-policies:79 | optional_agent_tool | skills/paperclip/references/routines.md:79 |
| skill:skills/paperclip/references/routines.md:activity-gated-scheduled-runs:90 | optional_agent_tool | skills/paperclip/references/routines.md:90 |
| skill:skills/paperclip/references/routines.md:example-skip-quiet-nights:110 | optional_agent_tool | skills/paperclip/references/routines.md:110 |
| skill:skills/paperclip/references/routines.md:adding-triggers:129 | optional_agent_tool | skills/paperclip/references/routines.md:129 |
| skill:skills/paperclip/references/routines.md:schedule-cron:139 | optional_agent_tool | skills/paperclip/references/routines.md:139 |
| skill:skills/paperclip/references/routines.md:webhook:153 | optional_agent_tool | skills/paperclip/references/routines.md:153 |
| skill:skills/paperclip/references/routines.md:api-manual-only:170 | optional_agent_tool | skills/paperclip/references/routines.md:170 |
| skill:skills/paperclip/references/routines.md:updating-and-deleting-triggers:182 | optional_agent_tool | skills/paperclip/references/routines.md:182 |
| skill:skills/paperclip/references/routines.md:manual-run:199 | optional_agent_tool | skills/paperclip/references/routines.md:199 |
| skill:skills/paperclip/references/routines.md:updating-a-routine:215 | optional_agent_tool | skills/paperclip/references/routines.md:215 |
| skill:skills/paperclip/references/routines.md:reading-routines-and-runs:226 | optional_agent_tool | skills/paperclip/references/routines.md:226 |
| skill:skills/paperclip/references/workflows.md:paperclip-workflow-playbooks:1 | optional_agent_tool | skills/paperclip/references/workflows.md:1 |
| skill:skills/paperclip/references/workflows.md:project-setup-ceo-manager:7 | optional_agent_tool | skills/paperclip/references/workflows.md:7 |
| skill:skills/paperclip/references/workflows.md:openclaw-invite-ceo:22 | optional_agent_tool | skills/paperclip/references/workflows.md:22 |
| skill:skills/paperclip/references/workflows.md:setting-agent-instructions-path:50 | optional_agent_tool | skills/paperclip/references/workflows.md:50 |
| skill:skills/paperclip/references/workflows.md:company-import-export:79 | optional_agent_tool | skills/paperclip/references/workflows.md:79 |
| skill:skills/paperclip/references/workflows.md:self-test-playbook-app-level:106 | optional_agent_tool | skills/paperclip/references/workflows.md:106 |

## Legacy MCP Alias Index

This is a compatibility/traceability index, not a tool catalog. “Inherited disposition” is shown only to make the normative target easy to audit.

| Legacy MCP name | Folded into normative row | Inherited disposition | Source anchor |
| --- | --- | --- | --- |
| paperclipMe | eval:hb-inbox-lite-01 | control_plane_owned | packages/mcp-server/src/tools.ts:316 |
| paperclipInboxLite | eval:hb-inbox-lite-01 | control_plane_owned | packages/mcp-server/src/tools.ts:322 |
| paperclipListAgents | eval:rf-api-mgr-heartbeat-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:328 |
| paperclipListSkills | eval:rf-cskill-audit-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:334 |
| paperclipGetAgent | eval:rf-api-mgr-heartbeat-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:340 |
| paperclipListIssues | eval:se-q-filters-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:349 |
| paperclipGetIssue | eval:se-get-issue-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:364 |
| paperclipGetHeartbeatContext | eval:hb-context-01 | control_plane_owned | packages/mcp-server/src/tools.ts:370 |
| paperclipListComments | eval:se-get-issue-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:379 |
| paperclipGetComment | eval:hb-wake-comment-01 | control_plane_owned | packages/mcp-server/src/tools.ts:392 |
| paperclipListIssueApprovals | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:399 |
| paperclipListDocuments | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:405 |
| paperclipGetDocument | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:411 |
| paperclipListDocumentRevisions | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:418 |
| paperclipListProjects | eval:rf-wf-project-setup-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:428 |
| paperclipGetProject | eval:rf-wf-project-setup-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:434 |
| paperclipGetIssueWorkspaceRuntime | eval:rf-iws-start-url-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:443 |
| paperclipControlIssueWorkspaceServices | eval:rf-iws-start-url-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:449 |
| paperclipWaitForIssueWorkspaceService | eval:rf-iws-target-restart-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:466 |
| paperclipListGoals | eval:su-parent-goal-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:492 |
| paperclipGetGoal | eval:su-parent-goal-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:498 |
| paperclipListApprovals | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:504 |
| paperclipCreateApproval | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:513 |
| paperclipGetApproval | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:522 |
| paperclipGetApprovalIssues | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:528 |
| paperclipListApprovalComments | eval:ap-approval-deny-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:534 |
| paperclipCreateIssue | eval:su-parent-goal-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:540 |
| paperclipUpdateIssue | eval:st-done-comment-01 | always_agent_tool | packages/mcp-server/src/tools.ts:547 |
| paperclipCheckoutIssue | eval:co-body-contract-01 | control_plane_owned | packages/mcp-server/src/tools.ts:554 |
| paperclipReleaseIssue | eval:er-release-01 | control_plane_owned | packages/mcp-server/src/tools.ts:566 |
| paperclipAddComment | eval:cm-multiline-01 | always_agent_tool | packages/mcp-server/src/tools.ts:572 |
| paperclipSuggestTasks | eval:ix-suggest-tasks-01 | always_agent_tool | packages/mcp-server/src/tools.ts:579 |
| paperclipAskUserQuestions | eval:ix-questions-01 | always_agent_tool | packages/mcp-server/src/tools.ts:591 |
| paperclipRequestConfirmation | eval:ix-confirmation-plan-01 | always_agent_tool | packages/mcp-server/src/tools.ts:603 |
| paperclipRequestCheckboxConfirmation | eval:ix-checkbox-01 | always_agent_tool | packages/mcp-server/src/tools.ts:615 |
| paperclipRequestDecisionView | eval:ix-checkbox-01 | always_agent_tool | packages/mcp-server/src/tools.ts:627 |
| paperclipUpsertIssueDocument | eval:dp-plan-doc-01 | always_agent_tool | packages/mcp-server/src/tools.ts:639 |
| paperclipRestoreIssueDocumentRevision | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:650 |
| paperclipLinkIssueApproval | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:665 |
| paperclipUnlinkIssueApproval | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:674 |
| paperclipApprovalDecision | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:684 |
| paperclipAddApprovalComment | eval:ap-approval-deny-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:706 |
| paperclipApiRequest | eval:rf-api-404-report-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:715 |

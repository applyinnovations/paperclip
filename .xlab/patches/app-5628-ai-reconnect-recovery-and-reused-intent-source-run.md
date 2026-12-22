# Auto-clear eligible `configuration_incomplete` holds on AI grant reconnect and fix reused `connection_intent` `sourceRunId` mismatch

- Branch: `APP-5628-build-auto-clear-eligible-configuration_incomplete-holds-on-ai-grant-reconnect-and-fix-reused-connection_intent` ([#506](https://github.com/applyinnovations/paperclip/pull/506))
- Upstream status: Not yet offered; generic bug fix eligible for upstream PR once merged
- Disposition: upstream-pr — generic post-reconnect recovery and reused connection-intent bug fix for any Paperclip instance
- Review-by: 2027-03-22
- Why-not-Layer-0: Reusing pending `connection_intent` cards (`issueThreadInteractionService.createConnectionIntent`), validating active `configuration_incomplete` holds (`satisfied-connection-intents.ts`), and reconciling blocked holds on `DELIVERY_QUEUES.connection` (`connectionIntentDeliveryService`) are core server control-plane transactions with no plugin hook or Layer 0 seam.

Fixes the remaining post-reconnect recovery and reused `connection_intent` `sourceRunId` gaps on `xlab` (APP-5628, part of APP-5388):

1. Updates `issueThreadInteractionService.createConnectionIntent` so reusing a pending non-setup `purpose: "ai"` card on a newer run advances `sourceRunId`, `sourceIdentityContextId`, and `originCommentIds` instead of leaving `sourceRunId` pinned to Run 1.
2. Hardens `currentAiBlockedTaskRecovery` in `server/src/services/satisfied-connection-intents.ts` so:
   - reused `purpose: "ai"` cards whose `sourceRunId` still points to an earlier failed `isAiConnectionConfigurationFailure` run on the same issue/agent/provider restore cleanly on both manual acceptance and automatic AI grant reconnect, while still rejecting newer non-AI failures, reassigned agents, different recovery causes, and provider mismatches;
   - `latest` run lookup also falls back to `nativeIssueId::text`;
   - blocked issues with unresolved first-class dependency blockers are never prematurely retired or reopened (`getDependencyReadiness`).
3. Adds `server/src/services/ai-connection-recovery-reconciliation.ts` (and continuous batch drainage via `satisfiedConnectionIntentService.hasMore()`) wired into `connectionIntentDeliveryService` and `server/src/index.ts` so cardless (or previously accepted but unrestored) eligible `configuration_incomplete` holds also auto-clear on AI grant reconnect in bounded, idempotent, sleep-safe batches with system attribution and deduplicated `forceFreshSession: true` wakes, while preserving every safety guard.

Modified files: `server/src/services/ai-connection-recovery-reconciliation.ts`, `server/src/services/satisfied-connection-intents.ts`, `server/src/services/connection-intent-delivery.ts`, `server/src/services/issue-thread-interactions.ts`, `server/src/index.ts`, `server/src/__tests__/ai-connections.test.ts`, `.xlab/ci-test-map.txt`.

Checkpoint `1aadbd1962a8` (APP-8149). Check reused card sources against the latest eligible failure while retaining upstream manual hold, workspace, replay and process-stop checks. The multi-agent test counts only wakes for the isolated company’s agents during a global delivery sweep.

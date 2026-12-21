# Recheck native restore holds and continue after confirmed destruction

- Branch: `APP-6540-build-re-arm-stop-proof-and-auto-settle-destroyed-nativeworkspacesync-preserve_without_replay_v1-restore-holds` ([#363](https://github.com/applyinnovations/paperclip/pull/363)), [APP-8014](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-8014-build-auto-settle-destroyed-sandbox-native_workspace_sync_out_retry_exhausted-source_unavailable-holds-via-nati)
- Upstream status: Not yet offered
- Disposition: upstream-pr

A sandbox can outlive the stop verification window. Include resolved no-replay
holds in bounded recovery, escalate spent checks, and release a native sync hold
only after all source allocations have bound destruction receipts. The next
turn uses saved work without applying unverified files.

The same sweep handles exhausted native exports when the source is unavailable
and recovery requires an alternative strategy. Use the prepared sync lease
when the run has no recorded restore list. Keep the block for any unconfirmed
allocation, active writer, pending effect or uncertain action. A confirmed
loss releases only the status owned by that hold and prevents replay.
Track attempts with `paperclip_workspace_recovery_native_export_fallback_total`
by outcome. The recovery log links each outcome to its run, action and cause.

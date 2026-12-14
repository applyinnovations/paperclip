# Recheck native restore holds and continue after confirmed destruction

- Branch: `APP-6540-build-re-arm-stop-proof-and-auto-settle-destroyed-nativeworkspacesync-preserve_without_replay_v1-restore-holds`
- Upstream status: Not yet offered
- Disposition: upstream-pr

A sandbox can outlive the stop verification window. Include resolved no-replay
holds in bounded recovery, escalate spent checks, and release a native sync hold
only after all source allocations have bound destruction receipts. The next
turn uses saved work without applying unverified files.

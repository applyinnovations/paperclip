# Guarded plugin entry into a configured review stage

- Branch: `APP-7746-build-add-guarded-issues-enterreviewstage-plugin-host-seam-in-paperclip-core`
- Upstream status: Generic Layer 1 host operation, pending upstream submission.
- Disposition: upstream-pr
- Review-by: 2027-03-01
- Why-not-Layer-0: Plugins cannot lock the issue, evaluate private blockers or settle stranded recovery in the same transaction. The execution decision read API only lists past decisions.

The SDK and host expose `issues.enterReviewStage` under the existing update and wake permissions. The host uses the execution policy to select the reviewer and preserves pending review assignments. Only eligible stranded recovery can be released. The transaction records the issue change before a separate wake, so a caller can retry a failed wake without repeating the transition. The caller owns the external trigger and its deduplication.

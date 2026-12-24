# Repeat SHA reviews after a later stage requests changes (APP-6531)

- Branch: `APP-6531-build-reset-completed-requirereviewedsha-review-stages-on-resubmission-after-later-stage-changes_requested`
- Upstream status: Depends on the APP-712 reviewed SHA flag. Offer together with that change.
- Disposition: keep-minimal

A later change request can lead to a new PR head. On resubmission the server
repeats the earliest completed SHA review and every following stage. It keeps
earlier non-SHA decisions through the existing stage-based hydration path.
The decision history stays intact. The transition does not compare Git heads,
so this also covers resubmissions with an unchanged head.

The policy transition in `server/src/services/issue-execution-policy.ts` owns
stage selection and exclusion of the executor. The optional execution state
field `reviewReplayUntilStageId` in the shared issue type and validator keeps
the agent round count through intermediate approvals until the requesting
stage resumes. Without it, each repeat approval would reset the limit.
Existing JSON state needs no migration. The policy and decision event tests
cover the transition and persisted history. The no-executor round limit test
also follows the existing APP-2906 blocked handoff.

Drop this patch when upstream repeats commit-specific reviews on resubmission
and preserves the requesting stage's round limit.

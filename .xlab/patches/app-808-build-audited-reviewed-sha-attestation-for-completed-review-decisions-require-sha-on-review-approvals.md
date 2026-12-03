# Reviewed-SHA attestation on a recorded approval (`POST /api/issues/:id/execution-decisions/:decisionId/reviewed-sha`, `issue.execution_decision.amended`)

- Branch: `APP-808-build-audited-reviewed-sha-attestation-for-completed-review-decisions-require-sha-on-review-approvals` ([#143](https://github.com/applyinnovations/paperclip/pull/143))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic review attestation

A review approval saved without a `Reviewed-SHA` line could never be corrected once its stages completed (APP-661, APP-824): a later comment records no decision and the GitHub gate stays pending. The decision's own actor (same agent or same user; no board override) can now attest a missing SHA once on an `approved` decision. The body, `createdAt` and stage state are kept; the attestation is its `issue.execution_decision_amended` activity row (who, when, run, comment), trusted only when written by the decision's own actor, and sent to plugins as `issue.execution_decision.amended`. `issue.execution_decision*` activity actions are now reserved: the board's generic `POST /companies/:id/activity` and plugin `ctx.activity.log` refuse them, which also stops either from faking a `recorded` event. Decisions report `reviewedShaSource` (`body` / `attestation`) and `reviewedShaAttestedAt`. No schema change

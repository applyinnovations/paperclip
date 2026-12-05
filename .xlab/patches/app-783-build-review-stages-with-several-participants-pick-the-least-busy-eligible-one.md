# Multi-participant review stages pick the least-busy eligible participant (APP-783)

- Branch: `APP-783-build-review-stages-with-several-participants-pick-the-least-busy-eligible-one` ([#142](https://github.com/applyinnovations/paperclip/pull/142))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic stage assignment

`selectStageParticipant` always returned the first participant, so every `[Code Reviewer, Code Reviewer 2]` review went to Code Reviewer (26+ reviews overnight 27–28 Nov while Code Reviewer 2 sat idle). `loadStageParticipantLoads` counts each participant's open `in_review` assignments plus queued and running heartbeat runs, and flags agents that are not invokable or in `error`. Every `applyIssueExecutionPolicyTransition` call site passes it in. Selection keeps `preferred` and `exclude`, skips ineligible agents while an eligible one remains, then takes the lowest load, with ties going to stage order. Queries run only when a stage has several participants. `issue-execution-policy-routes.test.ts`'s hand-rolled db mock has no `groupBy`, so it mocks `loadStageParticipantLoads` to `{}` (APP-1240). No schema change

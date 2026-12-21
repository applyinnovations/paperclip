# Another agent's plain comment on a blocked task held by a board/workspace recovery or open blockers saves without waking the assignee

- Branch: `APP-8062-build-suppress-non-resume-agent-comment-wakeups-on-blocked-issues-with-active-recovery-holds-paperclip`
- Upstream status: Not yet offered; generic bug fix, upstream candidate
- Disposition: upstream-pr — upstream's comment-wake decision has no notion of a recovery hold or open blockers on a blocked task
- Review-by: 2027-03-21
- Why-not-Layer-0: the assignee wake is decided inside the comment routes (`POST /issues/:id/comments`, `PATCH /issues/:id`) after the comment commits; a plugin cannot veto a core wake, and no existing record covers the `issue_commented` wake on blocked tasks.

On 2026-12-20 (APP-3602) the CTO posted a scope note with `resume: false` on a task that was `blocked` under an active board `workspace_validation` recovery action (`workspace_source_quarantined`). `shouldWakeAssigneeForIssueComment` wakes on any non-self comment unless the task is closed, so the note queued a run. The assigned-work sweep saw a blocked task with a live run (`blocked_with_live_run`) and moved it to `todo`, past the board hold. The run then failed into the same quarantine, opened a new board recovery action and re-blocked the task.

`server/src/services/issue-comment-wake-hold.ts` adds `agentCommentWakeHeldByIssueBlock`. Both comment-wake branches in `routes/issues.ts` gain one condition that calls it. For an agent actor without `resume: true` on a `blocked` task, it holds the `issue_commented` wake when the task's active recovery action is board- or person-owned or a `workspace_validation` hold, or when the task has unresolved first-class blockers. The comment is still saved, and the assignee reads it on its next turn. People's comments, explicit resumes (which keep their own blocker gate) and comments on tasks that are not blocked are unchanged. A failed lookup keeps the wake, as before.

The sweep's `blocked_with_live_run` lift is unchanged. With the wake held, the comment leaves no run for the sweep to act on. A run that a person's comment or the hold's owner starts still needs that lift, so it can check the task out. No schema change.

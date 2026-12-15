# Native waits need a verified wake path: unbacked `response_wake` yields and prose-only `paperclip_block` self/external waits

- Branch: `APP-6873-require-verified-wait-authority`
- Upstream status: Not yet offered; generic, upstream candidate (builds on `blocked-root-wake-targets`)
- Disposition: upstream-pr — generic native-run liveness behaviour with no deployment knowledge; two seam files plus thin calls from the arbiter and completion feedback

A native run on a Standard task could end `succeeded` waiting on nothing. A
`paperclip_finish` yield with `continuation.kind: "response_wake"` and no
remaining work settled as `response_wake_waiting_for_input` with no effects,
even with no pending card, Board comment, chat, plan wait or dependency, and
recovery then counted it as a durable wait until a person happened to comment.
`paperclip_block` with an external or self-owned agent blocker could also
rest the task `blocked` on prose alone ("waiting on legal rollout"), which the
`PATCH /api/issues/:id` prose-only self-wait guard does not cover.

- `server/src/services/native-runtime/native-wait-authority-feedback.ts`
  (called from `nativeCompletionFeedback`, after pending cards, approvals,
  review stages and unresolved dependencies are ruled out):
  - a Standard-mode `response_wake` yield with no active external chat, no
    published GitHub review wait, no plan wait, no direct user-comment origin
    and no pending child-completion wake is rejected with correction guidance
    (`set_task_monitor` + `continuation.kind: "monitor"`,
    `request_human_input`, or `paperclip_block` with a concrete wake target);
  - a `blocked` report whose blocker is `external` or names the reporting
    agent itself is rejected unless an eligible monitor is scheduled or
    `unblockAction` names a GitHub issue/PR (`resolveUnblockWakeTarget` from
    `blocked-root-wake-targets`). The guidance points to `set_dependencies`,
    `owner/repo#N`, `blocker.owner.kind: "user"`, or a monitor.
    Conversation tasks and automatically continued environment/tool outage
    blockers are unchanged.
- `server/src/services/native-runtime/response-wake-authority.ts` (called
  from `arbitrateNativeStatus` at the generic `response_wake` branch): when no
  verified authority remains (conversation, unresolved dependency, pending
  child completion, pause hold, scheduled monitor; governance, chat, Board and
  plan waits are settled earlier), the arbiter no longer grants
  `response_wake_waiting_for_input`. It records
  `response_wake_wait_authority_missing`: one bounded same-agent continuation
  with the correction (`native-completion-incomplete` key), then a preserved
  status with a recovery step, as Plan mode does for a missing plan.
- The finalizer reads the pause hold for every `response_wake` yield, not
  only those with blocking remaining work, so a paused tree stays a wait.

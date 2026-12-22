# Recovery starts a real turn instead of resuming a provider-turn wait that already ended

- Branch: `APP-8373-build-prevent-provider_turn_wait_ended-from-triggering-passive-exact_checkpoint_resume-retries-or-board-recover` ([#506](https://github.com/applyinnovations/paperclip/pull/506))
- Upstream status: Not yet offered; generic bug fix in upstream's provider-turn wait, upstream candidate
- Disposition: upstream-pr — generic recovery fix inside upstream's own `executeNativeSession` recovery decision
- Review-by: 2027-03-22
- Why-not-Layer-0: the decision to resume a passive provider-turn wait is made inside the Runner's `executeNativeSession` recovery path from the session checkpoint and durable replay; no plugin, container image or deployment config sees or can change it, and no existing record covers `native-provider-turn-wait.ts`.

A native turn that completes with `awaitingProviderTurn: true` and no result makes the controller wait up to `PROVIDER_TURN_WAIT_CAP_MS` for the provider's own next turn. If that wait ends (limit, a person's comment, or the Runner's `run_terminal` before suspension), the attempt ends `native_finalization_missing` and the server retries with `exact_checkpoint_resume`. The checkpoint still said `awaitingProviderTurn: true`, so recovery re-entered the same passive wait, anchored at attempt 1's terminal: it ended again in under a second, every retry was spent, and the run raised a Board `native_session_retry_exhausted` card and held `execution_recovery_reconciliation_hold`.

Now recovery resumes the wait only while it is still live. When the wait limit has already passed (`providerTurnWaitLimitPassed`) or durable replay holds a `provider_turn_wait_ended` acknowledgement after the awaited terminal (`endsProviderTurnWait`), it starts one real `paperclip.native-continuation.v1` turn. That turn tells the agent the wait ended and background processes may be gone, asks it to reconcile workspace, PR and task state without waiting passively, and to settle with `paperclip_finish` or `paperclip_block`. A controller restart mid-wait whose limit has not passed and that has no acknowledgement still resumes the wait. Ordinary no-result turns keep the disposition-only recovery prompt and today's retry and escalation path. Server code is unchanged.

## Where it lives

- `packages/paperclip-runner/src/native-provider-turn-wait.ts`: `endsProviderTurnWait` and `providerTurnWaitLimitPassed` helpers; `endedBy` uses the first.
- `packages/paperclip-runner/src/native-session-runtime.ts`: `replayCheckpointedTurnTerminal`, the `providerTurnWaitEnded` recovery decision, the continuation prompt, and one `else if` branch that starts it.
- `packages/paperclip-runner/src/native-session-runtime.provider-turn.test.ts`: the post-expiry restart case now expects the continuation turn; both production sequences (cap and `run_terminal`) and a live-wait guard are new cases.

Checkpoint `1aadbd1962a8` (APP-8149). Reuse upstream’s terminal replay and clear the wait flag on completion. Older checkpoints that retain the flag start a continuation when the wait has expired or replay proves it ended. Cleared checkpoints keep the upstream disposition path.

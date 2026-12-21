# Short-circuit chat-control recovery stop on non-chat issues past MAX_ANCESTRY (APP-7364)

- Branch: `APP-7364-build-short-circuit-chat-control-recovery-stop-on-non-chat-issues-to-fix-verifier-34-9h-claim_declined-deadlock`
- Upstream status: Not yet offered; generic upstream bug fix, to be offered upstream after merge
- Disposition: upstream-pr
- Review-by: 2027-03-15
- Why-not-Layer-0: `readChatControlRecoveryStop` and `withChatControlRecoveryGate` are core server run-claim guards in `server/src/services/` that cannot be overridden from a plugin or deployment config.

Previously, `readChatControlRecoveryStop()` walked up to `MAX_ANCESTRY = 64` `heartbeat_runs` rows even for non-chat issues (zero `chat_conversations` rows). Once a long-lived non-chat issue accumulated >64 consecutive `issue_continuation_needed` runs, walking past 64 ancestors fell through to `{ kind: "unresolved" }`, and `withChatControlRecoveryGate(run, "claim", ...)` silently returned `null` without logging — leaving the queued run permanently deadlocked (`claim_declined`) forever while also executing up to ~256 unnecessary DB queries per claim attempt.

Fix:
- `server/src/services/chat-control-recovery-stop.ts`: after validating the starting run (`depth === 0`) against `(companyId, issueId, agentId)`, run a single indexed lookup on `chat_conversations (company_id, issue_id)` (`chat_conversations_issue_idx`). When no row exists, immediately return `{ kind: "clear" }`.
- `server/src/services/heartbeat/queue.ts`: emit a structured `logger.warn` (`runId`, `agentId`, `companyId`, `issueId`, `reason: "chat_control_recovery_proof_unresolved"`) whenever a queued automation run is deferred at claim time for an unresolved chat-control recovery proof or invalid admission marker (preserving non-terminal deferral at `stage === "claim"` required by existing chat-control tests).
- `server/src/services/heartbeat/queue.test.ts`: added regression tests proving >64 consecutive continuations on a non-chat issue return `{ kind: "clear" }` and claim cleanly, while chat-linked committed closes still return `{ kind: "stopped" }` and unresolved chat-linked claims stay queued and emit the structured warning.

# Refuse an agent's hand-off of a CI rerun to a user (APP-1122)

- Branch: `APP-1122-refuse-agent-handoff-of-ci-rerun-to-user` ([#163](https://github.com/applyinnovations/paperclip/pull/163))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

Adds a configurable agent hand-off guard (`packages/shared/src/agent-handoff-guard.ts` + `server/src/routes/issues.ts`) that refuses agent-initiated issue hand-offs to a human user when the issue asks the user to rerun CI checks instead of the agent handling or re-triggering CI itself.

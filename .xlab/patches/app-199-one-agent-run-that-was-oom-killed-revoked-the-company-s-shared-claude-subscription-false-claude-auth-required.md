# A killed run never revokes a shared AI subscription

- Branch: `APP-199-one-agent-run-that-was-oom-killed-revoked-the-company-s-shared-claude-subscription-false-claude_auth_required`
- Upstream status: Partially superseded at checkpoint `83655e086ff5` (`parse.ts` now uses upstream's `isPlainLine` + `parsed === null` / `terminalFailed` classifier); `execute.ts` OOM/signal guard and server probe remain carried
- Disposition: upstream-pr — generic auth-state bug fix

An agent run OOM-killed during a typecheck was classified `claude_auth_required` because the login-prompt match scanned the agent's own stream-json tool output, and that one run revoked the company's shared Claude grant (twice on 2026-11-24). The claude_local adapter now matches login prompts only on plain-text CLI lines, ignores login text on a signal or exit 137/143 while preserving a structured 401 recorded before intentional terminal cleanup, and the server probes a shared grant before revoking it, revoking only on a 401

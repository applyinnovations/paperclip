# Suppress and auto-resolve Connect prompts for providers the agent already reaches

- Branch: `APP-2074-suppress-and-auto-resolve-connect-prompts-for-already-connected-providers-openai-github-grafana` ([#234](https://github.com/applyinnovations/paperclip/pull/234))
- Upstream status: Not yet offered. The runtime-access half depends on fork code (`run-mcp-server-tokens.md`, `github-app-installation-credentials.md`); the AI-card sweep and provider-question expiry are generic and could be offered on their own.
- Disposition: keep-minimal

Agents asked the board to "Connect" GitHub, Grafana and OpenAI although the company already reached them, and the cards never cleared. GitHub came through the operator GitHub App (`github-app-installation-credentials.md`), which has no `toolConnections` row, so `connection_request` created a card. Grafana is an operator-run MCP server (`run-mcp-server-tokens.md`), so `connections_search` only saw an aggregator route and had the agent ask a `connection-provider:<slug>` question. A failed AI selection left an AI-purpose reconnect card that the existing-access sweep skipped, because it ignored every purpose and every `blocked` task.

A new `runtime-provider-access.ts` recognises access the agent already receives at runtime: a run-MCP server that applies to the agent and whose upstream token is obtainable now, or a GitHub App installation token that resolves now. Like the existing satisfied-intent sweep, it only verifies existing access and never installs, grants or adopts anything. When the access is there, `connection_request` and `connections_search` return an "already connected; treat the failure as a runtime, MCP or credential fault" result instead of creating a card or a provider question, and the server refuses an agent-created `connection-provider:*` question with `interaction_provider_already_connected`. Each refusal is logged as `connection.request_suppressed`. The existing sweep in `satisfied-connection-intents.ts` now also retires pending runtime-access cards and provider questions once the access works, and AI cards (including on `blocked` tasks) once the requesting agent's own AI account selects again and is active, enabled and healthy. Provider questions also expire when their task is done. Because the sweep runs on existing hooks, it also clears the cards that are already open. A system withdrawal is not treated as a user decline of the provider choice.

## Where it lives

- `server/src/services/runtime-provider-access.ts` (new); `run-mcp-servers.ts` adds a shared upstream-token cache that the `/api/run-mcp` route now uses, so readiness checks reuse the route's token.
- `server/src/services/connection-intents.ts`: one guard in search and one in `request`.
- `server/src/services/satisfied-connection-intents.ts`, `connection-intent-delivery.ts`, `issue-thread-interactions.ts`: the sweep, the question refusal and done-task expiry.
- `ui/src/lib/activity-format.ts`: label for the new activity.
- Tests: new `server/src/__tests__/already-connected-provider-prompts.test.ts` and `already-connected-openai-prompt.test.ts`; upstream test files are unchanged.

Drop the runtime-access half together with `run-mcp-server-tokens.md` and `github-app-installation-credentials.md`; drop the rest if upstream ships equivalent sweeping of AI and provider-choice prompts.

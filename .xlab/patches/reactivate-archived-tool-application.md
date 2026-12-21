# Reactivate archived `tool_applications` rows on connection reuse and surface active connections in Connectors UI

- Branch: `fix/reactivate-archived-tool-application`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic bug fix

Archiving the last connection of a provider archives its parent `tool_applications` row (`status = "archived"`, `archivedAt = <timestamp>`). Connecting a new AI account (or AI router pool / tool connection) later reused that existing row via `onConflictDoNothing` or `applicationId` without resetting `status = "active"` and `archivedAt = null`, while `Browse.tsx` filtered out archived applications before attaching active connections, making all newly connected accounts invisible in the Connectors UI. Server connection creation, reconnect, finish, and OAuth callback paths now reactivate archived `tool_applications` rows and clear `archivedAt` inside the transaction, and `Browse.tsx` retains archived or missing parent applications when active connections reference them. No schema change

## Checkpoint `f91e05406d0c` (APP-1766)

The precompiled gallery endpoint matcher (`e631c51ce`) moved out of `ui/src/pages/apps/Browse.tsx` into `ui/src/pages/apps/gallery-endpoint-matcher.ts`, which has its own test, to keep the fork's lines in `Browse.tsx` few. Upstream's new pending-first-sign-in filter is folded into our active-applications filter. Upstream deleted `Browse.test.tsx` (#22831), so the UI cases for archived apps and missing-app connections are not carried.

## Checkpoint `83655e086ff5` review (APP-5370)

Assessed against upstream `#23777`, `#23845`, and `#23900` (`0d62ebaed4`). `#23900` stops reviving archived `tool_connections` rows, which is separate from parent `tool_applications.archivedAt`: upstream `tool-access.ts` still sets `status: "active"` without clearing `archivedAt: null` on `tool_applications`, and `Browse.tsx` still needs archived parent applications retained when active connections reference them. Keeping `upstream-pr`.

Checkpoint `1aadbd1962a8`: upstream #25641 deleted `server/src/services/smoke-lab.ts`, which took the fork's `archivedAt: null` change with it. The reactivation stays in `tool-access.ts`, after upstream's in-transaction `assertSecretsIssuedForAddress`, and in `tool-access/oauth/direct-callback.ts`, now using upstream's `updatedConnection.applicationId`.

# Reactivate archived `tool_applications` rows on connection reuse and surface active connections in Connectors UI

- Branch: `fix/reactivate-archived-tool-application`
- Upstream status: Not yet offered; generic, upstream candidate

Archiving the last connection of a provider archives its parent `tool_applications` row (`status = "archived"`, `archivedAt = <timestamp>`). Connecting a new AI account (or AI router pool / tool connection) later reused that existing row via `onConflictDoNothing` or `applicationId` without resetting `status = "active"` and `archivedAt = null`, while `Browse.tsx` filtered out archived applications before attaching active connections, making all newly connected accounts invisible in the Connectors UI. Server connection creation, reconnect, finish, and OAuth callback paths now reactivate archived `tool_applications` rows and clear `archivedAt` inside the transaction, and `Browse.tsx` retains archived or missing parent applications when active connections reference them. No schema change

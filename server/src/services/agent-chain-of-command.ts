import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";

/**
 * True when `managerAgentId` is in `agentId`'s chain of command: its direct
 * manager or any manager above it (recursive `reports_to`). Every hop stays
 * in the same company. `UNION` (not `UNION ALL`) drops revisited rows, so a
 * reporting line corrupted into a loop terminates instead of recursing
 * forever. An agent is not its own manager.
 */
export async function isInAgentChainOfCommand(
  db: Db,
  agentId: string,
  managerAgentId: string | null | undefined,
): Promise<boolean> {
  if (!managerAgentId || managerAgentId === agentId) return false;
  const rows = await db.execute(sql`
    WITH RECURSIVE chain(id, company_id, reports_to) AS (
      SELECT id, company_id, reports_to FROM agents WHERE id = ${agentId}
      UNION
      SELECT mgr.id, mgr.company_id, mgr.reports_to
      FROM agents mgr
      JOIN chain
        ON mgr.id = chain.reports_to AND mgr.company_id = chain.company_id
    )
    SELECT 1 AS managed FROM chain WHERE id = ${managerAgentId} LIMIT 1
  `);
  return Array.isArray(rows) && rows.length > 0;
}

import { sql, type SQL } from "drizzle-orm";

export const ACTIVE_WORKSPACE_EXPORT_RECOVERY_CAUSES = [
  "native_workspace_sync_out_unrecoverable",
  "native_workspace_sync_out_retry_exhausted",
] as const;

export function activeWorkspaceRecoveryActionSql(companyIdSql: SQL, issueIdSql: SQL | null, runIdSql: SQL) {
  return sql`exists (
    select 1 from issue_recovery_actions active_workspace_recovery
    where active_workspace_recovery.company_id = ${companyIdSql}
      ${issueIdSql ? sql`and active_workspace_recovery.source_issue_id = ${issueIdSql}` : sql``}
      and (
        active_workspace_recovery.evidence->>'runId' = ${runIdSql}::text
        or active_workspace_recovery.evidence#>>'{systemRecovery,sourceRunId}' = ${runIdSql}::text
        or active_workspace_recovery.evidence#>>'{workspaceRecovery,runId}' = ${runIdSql}::text
      )
      and (
        (
          active_workspace_recovery.evidence#>>'{workspaceRecovery,schema}' = 'paperclip.workspace-recovery.v1'
          and active_workspace_recovery.evidence->'siblingWorkspaceRecovery' is null
          and coalesce(active_workspace_recovery.evidence#>>'{systemRecovery,state}', '') not in ('complete', 'exhausted')
          and coalesce(active_workspace_recovery.evidence#>>'{workspaceRecovery,status}', '') not in ('recovered', 'blocked')
          and (
            active_workspace_recovery.evidence#>>'{systemRecovery,state}' in ('scheduled', 'running', 'awaiting_evidence')
            or (
              active_workspace_recovery.status in ('active', 'escalated')
              and active_workspace_recovery.evidence#>>'{workspaceRecovery,status}' in ('queued', 'recovering')
            )
          )
        )
        or (
          active_workspace_recovery.status in ('active', 'escalated')
          and active_workspace_recovery.cause in (${sql.join(ACTIVE_WORKSPACE_EXPORT_RECOVERY_CAUSES.map(cause => sql`${cause}`), sql`, `)})
          and coalesce(active_workspace_recovery.evidence#>>'{systemRecovery,state}', '') not in ('complete', 'exhausted')
          and coalesce(active_workspace_recovery.evidence#>>'{workspaceRecovery,status}', '') not in ('recovered', 'blocked')
        )
      )
  )`;
}

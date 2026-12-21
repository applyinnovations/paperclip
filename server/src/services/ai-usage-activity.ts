import { connectionGrants, toolConnections } from "@paperclipai/db";
import { sql } from "drizzle-orm";

/**
 * Correlate with the current inventory grant. A scalar subscription lookup
 * lets PostgreSQL walk cost_events_company_subscription_occurred_idx backward
 * and stop at the first matching receipt. A seat can have multiple grants,
 * so require the run's original grant and connection too. Agent receipts
 * often leave responsible_user_id empty. The parent run identifies the user.
 */
export const lastSubscriptionActivitySeconds = sql<number | null>`(
  select extract(epoch from e.occurred_at)::double precision
  from cost_events e
  join heartbeat_runs r on r.id = e.heartbeat_run_id and r.company_id = e.company_id and r.agent_id = e.agent_id
  where e.company_id = ${connectionGrants.companyId}
    and e.subscription_id = (
      select s.subscription_id from ai_subscription_connections s
      where s.company_id = ${connectionGrants.companyId}
        and s.connection_id = ${connectionGrants.connectionId} and s.grant_id = ${connectionGrants.id}
    )
    and e.occurred_at between greatest(${connectionGrants.createdAt}, now() - interval '24 hours') and now()
    and e.billing_type in ('subscription_included', 'subscription_overage')
    and (e.input_tokens > 0 or e.cached_input_tokens > 0 or e.output_tokens > 0)
    and ${toolConnections.config} #>> '{ai,method}' = 'subscription'
    and e.provider = ${toolConnections.config} #>> '{ai,provider}'
    and r.context_snapshot #>> '{aiConnection,grantId}' = ${connectionGrants.id}::text
    and r.context_snapshot #>> '{aiConnection,connectionId}' = ${connectionGrants.connectionId}::text
    and r.responsible_user_id = ${connectionGrants.createdByUserId}
    and (e.responsible_user_id is null or e.responsible_user_id = r.responsible_user_id)
    and ${connectionGrants.revokedAt} is null
    and exists (
      select 1 from company_memberships m where m.company_id = ${connectionGrants.companyId}
        and m.principal_type = 'user' and m.principal_id = ${connectionGrants.createdByUserId} and m.status = 'active'
    )
    and (
      (${connectionGrants.kind} = 'user' and ${connectionGrants.subjectUserId} = ${connectionGrants.createdByUserId})
      or (${connectionGrants.kind} = 'organization' and (
        select count(*) = 1 and bool_and(m.subject_type = 'user' and m.subject_id = ${connectionGrants.createdByUserId})
        from connection_grant_members m
        where m.company_id = ${connectionGrants.companyId} and m.grant_id = ${connectionGrants.id}
      ))
    )
  order by e.occurred_at desc limit 1
)`;

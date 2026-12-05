import { and, asc, desc, eq, inArray, notInArray, sql, type SQLWrapper } from "drizzle-orm";
import { agents, heartbeatRunEvents, heartbeatRuns, type Db } from "@paperclipai/db";

type FailedRunRefs = { companyId: SQLWrapper; contextSnapshot: SQLWrapper; createdAt: SQLWrapper };

/**
 * A failed_run attention item stays open only while its issue is still live
 * and no later run for that issue has succeeded, whichever agent ran it.
 * Shared by the /attention feed and attention retention so the feed, its
 * counts and stored retention rows apply the same rule (APP-2069).
 */
export function failedRunStillOpenCondition(run: FailedRunRefs) {
  const ref = sql`coalesce(${run.contextSnapshot} ->> 'issueId', ${run.contextSnapshot} ->> 'taskId')`;
  const newerSucceeded = (match: ReturnType<typeof sql>) => sql`exists (
    select 1 from heartbeat_runs newer_run
    where newer_run.company_id = ${run.companyId}
      and newer_run.status = 'succeeded'
      and newer_run.created_at > ${run.createdAt}
      and ${match}
  )`;
  return sql<boolean>`not (
    ${ref} is not null and (
      exists (
        select 1 from issues terminal_issue
        where terminal_issue.company_id = ${run.companyId}
          and terminal_issue.status in ('done', 'cancelled')
          and terminal_issue.id = case
            when ${ref} ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (${ref})::uuid
          end
      )
      or ${newerSucceeded(sql`(newer_run.context_snapshot ->> 'issueId') = ${ref}`)}
      or ${newerSucceeded(sql`(newer_run.context_snapshot ->> 'taskId') = ${ref} and (newer_run.context_snapshot ->> 'issueId') is null`)}
    )
  )`;
}

export function listAttentionExhaustedRuns(db: Db, companyId: string) {
  // Recovery can revisit an exhausted run. Deduplicate its historical events
  // before joining run data so duplicate events never multiply the wire payload.
  const latestExhaustion = db
    .selectDistinctOn([heartbeatRunEvents.runId], {
      runId: heartbeatRunEvents.runId,
      eventId: heartbeatRunEvents.id,
      message: heartbeatRunEvents.message,
    })
    .from(heartbeatRunEvents)
    .where(and(
      eq(heartbeatRunEvents.companyId, companyId),
      eq(heartbeatRunEvents.eventType, "lifecycle"),
      sql`${heartbeatRunEvents.message} like 'Bounded retry exhausted%'`,
    ))
    .orderBy(asc(heartbeatRunEvents.runId), desc(heartbeatRunEvents.id))
    .as("latest_exhaustion");

  return db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      agentName: agents.name,
      status: heartbeatRuns.status,
      error: heartbeatRuns.error,
      errorCode: heartbeatRuns.errorCode,
      // Preserve JSON types and issueId/taskId fallback semantics without
      // transferring prompts, transcripts, or the rest of the run context.
      contextSnapshot: sql<Record<string, unknown>>`jsonb_build_object(
        'issueId', ${heartbeatRuns.contextSnapshot} -> 'issueId',
        'taskId', ${heartbeatRuns.contextSnapshot} -> 'taskId'
      )`,
      createdAt: heartbeatRuns.createdAt,
      updatedAt: heartbeatRuns.updatedAt,
      finishedAt: heartbeatRuns.finishedAt,
      exhaustionMessage: latestExhaustion.message,
    })
    .from(heartbeatRuns)
    .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
    .innerJoin(latestExhaustion, eq(latestExhaustion.runId, heartbeatRuns.id))
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      eq(agents.companyId, companyId),
      notInArray(agents.status, ["terminated"]),
      inArray(heartbeatRuns.status, ["failed", "timed_out"]),
      failedRunStillOpenCondition(heartbeatRuns),
    ))
    .orderBy(desc(heartbeatRuns.createdAt), desc(latestExhaustion.eventId));
}

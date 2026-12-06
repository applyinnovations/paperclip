-- paperclip:migration-compat online_compatible: adds two nullable columns without defaults and runs a one-time UPDATE that only fills them on issues with a human assignee. The previous release never reads or writes these columns, so it keeps working; an assignment it makes before cutover is left unstamped and is treated as no handoff, exactly as today.
ALTER TABLE "issues" ADD COLUMN "assignee_user_assigned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "assignee_user_assigned_by_user_id" text;--> statement-breakpoint
-- Backfill the current human assignment. Use the latest issue update that set
-- this assignee when the audit log has one; otherwise fall back to creation.
-- The assigner is the acting user, or NULL when an agent or the system did it.
UPDATE "issues" AS i
SET "assignee_user_assigned_at" = COALESCE(latest."created_at", i."created_at"),
  "assignee_user_assigned_by_user_id" = CASE
    WHEN latest."created_at" IS NOT NULL THEN latest."assigned_by_user_id"
    WHEN i."created_by_agent_id" IS NULL THEN i."created_by_user_id"
    ELSE NULL
  END
FROM "issues" AS src
LEFT JOIN LATERAL (
  SELECT a."created_at",
    CASE WHEN a."actor_type" = 'user' THEN a."actor_id" ELSE NULL END AS "assigned_by_user_id"
  FROM "activity_log" AS a
  WHERE a."company_id" = src."company_id"
    AND a."entity_type" = 'issue'
    AND a."entity_id" = src."id"::text
    AND a."action" = 'issue.updated'
    AND a."details"->>'assigneeUserId' = src."assignee_user_id"
    AND jsonb_typeof(a."details"->'_previous'->'assigneeUserId') IS NOT NULL
    AND a."details"->'_previous'->>'assigneeUserId' IS DISTINCT FROM src."assignee_user_id"
  ORDER BY a."created_at" DESC
  LIMIT 1
) AS latest ON true
WHERE i."id" = src."id"
  AND i."assignee_user_id" IS NOT NULL
  AND i."assignee_user_assigned_at" IS NULL;

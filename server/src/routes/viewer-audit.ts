import { Router, type Request, type Response } from "express";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  agents,
  approvals,
  companyMemberships,
  heartbeatRuns,
  inboxDismissals,
  instanceUserRoles,
  issueApprovals,
  issueComments,
  issueReadStates,
  issues,
  issueThreadInteractions,
  joinRequests,
  type Db,
} from "@paperclipai/db";
import {
  deriveAgentUrlKey,
  formatIssueExecutionStageApprovalId,
  INBOX_MINE_ACTIVE_ISSUE_STATUS_FILTER,
  ISSUE_STATUSES,
  ISSUE_SUMMARIES_MAX_IDS,
  isUuidLike,
  latestFailedRunsByAgent,
  normalizeIssueIdentifier as normalizeIssueReferenceIdentifier,
  type CompactIssue,
} from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import { collapseDuplicatePendingHumanJoinRequests } from "../lib/join-request-dedupe.js";
import { logger } from "../middleware/logger.js";
import { redactSensitiveText } from "../redaction.js";
import { accessService } from "../services/access.js";
import {
  approvalReadSqlCondition,
  authorizationService,
  issueReadSqlCondition,
  type AuthorizationActor,
} from "../services/authorization.js";
import {
  isPendingHumanExecutionStage,
  listPendingExecutionStageApprovalIssueIds,
} from "../services/execution-stage-approvals.js";
import { heartbeatService } from "../services/heartbeat.js";
import { isHeartbeatRunTerminalStatus } from "../services/heartbeat/run-lifecycle.js";
import {
  getHeartbeatRunReadDecisions,
  redactHeartbeatRunListRow,
} from "../services/heartbeat-run-privacy.js";
import { readInboxMine } from "../services/inbox-mine-read.js";
import {
  agentOwnedIssueForUserCondition,
  commentMentionsUserCondition,
  directHumanCommentCondition,
  humanAuthoredCommentCondition,
  pendingUserRequestRowCondition,
} from "../services/issue-participation.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { listIssueNavigationState, listIssueSummaries } from "../services/issue-summaries.js";
import {
  deriveIssueUserContext,
  ISSUE_LIST_DEFAULT_LIMIT,
  issueService,
  type IssueFilters,
} from "../services/issues.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { sidebarBadgeService } from "../services/sidebar-badges.js";
import { taskInterruptionPresentations } from "../services/task-interruption-presentation.js";
import {
  configuredViewerAuditGrants,
  viewerAuditGrantsAllow,
  type ViewerAuditGrantsState,
} from "../services/viewer-audit.js";
import { listSuccessfulRunHandoffStates, toCompactIssue } from "./issues.js";
import { buildDismissedAtByKey } from "./sidebar-badges.js";

const ACTIONABLE_APPROVAL_STATUSES = ["pending", "revision_requested"] as const;
const MAX_AUDIT_ISSUES_LIMIT = 50;
const MAX_OBSERVATION_COMMENTS = 50;
const MAX_OBSERVATION_INTERACTIONS = 200;
const VALID_ISSUE_STATUS_SET = new Set<string>(ISSUE_STATUSES);

type RunLookup = (input: { runId: string; agentId: string; companyId: string }) =>
  Promise<{ status: string; agentName: string } | null>;

export type ViewerAuditRouteDeps = {
  grants?: () => ViewerAuditGrantsState;
  lookupRun?: RunLookup;
};

type AuthorizedViewerAudit = {
  callerActor: Request["actor"];
  callerAgentUrlKey: string;
  targetCompanyId: string;
  viewerUserId: string;
  viewerActor: AuthorizationActor;
};

const summariesQuerySchema = z.object({
  viewerUserId: z.string().trim().min(1),
  navigation: z.literal("true").optional(),
  ids: z.string().transform((value) => value.split(",").map((id) => id.trim().toLowerCase()))
    .pipe(z.array(z.string().guid()).min(1).max(ISSUE_SUMMARIES_MAX_IDS))
    .transform((ids) => [...new Set(ids)]),
}).strict();

const issuesListQuerySchema = z.object({
  viewerUserId: z.string().trim().min(1),
  status: z.string().trim().min(1).optional(),
  agentOwned: z.enum(["true", "false"]).optional(),
  limit: z.string().trim().regex(/^\d+$/).transform(Number).pipe(
    z.number().int().min(1).max(MAX_AUDIT_ISSUES_LIMIT),
  ).optional(),
}).strict();

const inboxMineQuerySchema = z.object({
  viewerUserId: z.string().trim().min(1),
  status: z.string().trim().min(1).optional(),
}).strict();

const viewerOnlyQuerySchema = z.object({
  viewerUserId: z.string().trim().min(1),
}).strict();

function deny(res: Response, status: number, error: string) {
  res.status(status).json({ error });
}

function normalizeTimestamp(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function isDismissed(
  dismissedAtByKey: ReadonlyMap<string, number>,
  itemKey: string,
  activityAt: Date | string | null | undefined,
): boolean {
  const dismissedAt = dismissedAtByKey.get(itemKey);
  if (dismissedAt == null) return false;
  return dismissedAt >= normalizeTimestamp(activityAt);
}

function stripIssueClaimTokenHash<T extends Record<string, unknown>>(
  row: T,
): Omit<T, "claimTokenHash"> {
  if (!("claimTokenHash" in row)) {
    return row as Omit<T, "claimTokenHash">;
  }
  const { claimTokenHash: _claimTokenHash, ...safe } = row as T & {
    claimTokenHash?: unknown;
  };
  return safe;
}

function parseStatusCsv(raw: string | undefined): string[] | null {
  if (!raw) return null;
  const statuses = [...new Set(raw.split(",").map((item) => item.trim()).filter(Boolean))];
  if (statuses.length === 0) return [];
  if (!statuses.every((status) => VALID_ISSUE_STATUS_SET.has(status))) {
    return [];
  }
  return statuses;
}

/**
 * Operator-configured, off-by-default, strictly read-only (`GET`-only)
 * viewer-context inbox audit API.
 *
 * Mounted under `/api` after `actorMiddleware`. Never mutates `req.actor`,
 * never performs writes, and re-verifies the active run JWT, grant match, and
 * active human target-company membership on every request.
 */
export function viewerAuditRoutes(db: Db, deps: ViewerAuditRouteDeps = {}) {
  const router = Router();
  const grantsSource = deps.grants ?? (() => configuredViewerAuditGrants());
  const accessSvc = accessService(db);
  const authz = authorizationService(db);
  const issuesSvc = issueService(db);
  const sidebarBadgesSvc = sidebarBadgeService(db);
  const heartbeat = heartbeatService(db);
  const recoveryActionsSvc = issueRecoveryActionService(db);
  const runRedactions = createRunSecretRedactionRegistry(db);

  const lookupRun: RunLookup = deps.lookupRun ?? (async ({ runId, agentId, companyId }) => {
    const [row] = await db
      .select({ status: heartbeatRuns.status, agentName: agents.name })
      .from(heartbeatRuns)
      .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
      .where(and(
        eq(heartbeatRuns.id, runId),
        eq(heartbeatRuns.agentId, agentId),
        eq(heartbeatRuns.companyId, companyId),
        eq(agents.companyId, companyId),
      ))
      .limit(1);
    return row ?? null;
  });

  // Fail closed for the entire /viewer-audit namespace: 404 when disabled,
  // 405 for any non-GET method when enabled.
  router.use("/viewer-audit", (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    const state = grantsSource();
    if (!state.enabled) {
      deny(res, 404, "Viewer audit API is disabled");
      return;
    }
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      deny(res, 405, "Viewer audit endpoints are read-only (GET only)");
      return;
    }
    next();
  });

  async function authorizeViewerAudit(
    req: Request,
    res: Response,
  ): Promise<AuthorizedViewerAudit | null> {
    const state = grantsSource();
    if (!state.enabled) {
      deny(res, 404, "Viewer audit API is disabled");
      return null;
    }

    const actor = req.actor;
    if (
      actor.type !== "agent" ||
      actor.source !== "agent_jwt" ||
      !actor.runId ||
      !actor.agentId ||
      !actor.companyId
    ) {
      deny(res, 401, "Viewer audit endpoints require an agent run JWT");
      return null;
    }

    const runRow = await lookupRun({
      runId: actor.runId,
      agentId: actor.agentId,
      companyId: actor.companyId,
    });
    if (!runRow || isHeartbeatRunTerminalStatus(runRow.status)) {
      deny(res, 403, "The run is not active");
      return null;
    }

    const viewerUserId =
      typeof req.query.viewerUserId === "string" ? req.query.viewerUserId.trim() : "";
    if (!viewerUserId) {
      deny(res, 400, "viewerUserId query parameter is required");
      return null;
    }

    const targetCompanyId = ((req.params.targetCompanyId as string | undefined) ?? "")
      .trim()
      .toLowerCase();
    const callerAgentUrlKey = deriveAgentUrlKey(runRow.agentName, actor.agentId);

    if (
      !viewerAuditGrantsAllow(state.grants, {
        callerCompanyId: actor.companyId,
        callerAgentUrlKey,
        targetCompanyId,
        viewerUserId,
      })
    ) {
      deny(res, 403, "This agent is not granted viewer audit access for the requested company and viewer");
      return null;
    }

    const [memberships, adminRole] = await Promise.all([
      db
        .select({
          companyId: companyMemberships.companyId,
          membershipRole: companyMemberships.membershipRole,
          status: companyMemberships.status,
        })
        .from(companyMemberships)
        .where(and(
          eq(companyMemberships.companyId, targetCompanyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, viewerUserId),
          eq(companyMemberships.status, "active"),
        )),
      db
        .select({ id: instanceUserRoles.id })
        .from(instanceUserRoles)
        .where(and(
          eq(instanceUserRoles.userId, viewerUserId),
          eq(instanceUserRoles.role, "instance_admin"),
        ))
        .limit(1)
        .then((rows) => rows[0] ?? null),
    ]);

    if (memberships.length === 0) {
      deny(res, 403, "Viewer does not have an active human membership in the target company");
      return null;
    }

    const viewerActor: AuthorizationActor = {
      type: "board",
      userId: viewerUserId,
      companyIds: [targetCompanyId],
      memberships,
      isInstanceAdmin: Boolean(adminRole),
      source: "session",
    };

    logger.info(
      {
        callerCompanyId: actor.companyId,
        callerAgentId: actor.agentId,
        callerRunId: actor.runId,
        callerAgentUrlKey,
        targetCompanyId,
        viewerUserId,
        path: req.path,
      },
      "viewer audit read",
    );

    return {
      callerActor: actor,
      callerAgentUrlKey,
      targetCompanyId,
      viewerUserId,
      viewerActor,
    };
  }

  async function filterIssuesForViewer<
    T extends {
      id: string;
      companyId: string;
      projectId: string | null;
      parentId: string | null;
      assigneeAgentId: string | null;
      assigneeUserId: string | null;
      status: string;
    },
  >(viewerActor: AuthorizationActor, rows: T[]): Promise<T[]> {
    if (rows.length === 0) return [];
    const decisions = await authz.decideReads(
      viewerActor,
      rows.map((issue) => ({
        type: "issue" as const,
        companyId: issue.companyId,
        issueId: issue.id,
        projectId: issue.projectId,
        parentIssueId: issue.parentId,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        status: issue.status,
      })),
    );
    return rows.filter((_, index) => decisions[index]?.allowed);
  }

  async function loadViewerTouchTimes(
    companyId: string,
    viewerUserId: string,
    issueIds: readonly string[],
  ): Promise<Map<string, Date | null>> {
    if (issueIds.length === 0) return new Map();
    const idList = [...new Set(issueIds)];
    const [issueRows, commentRows, readRows] = await Promise.all([
      db
        .select({
          id: issues.id,
          createdByUserId: issues.createdByUserId,
          createdByAgentId: issues.createdByAgentId,
          originKind: issues.originKind,
          assigneeUserId: issues.assigneeUserId,
          createdAt: issues.createdAt,
          updatedAt: issues.updatedAt,
        })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), inArray(issues.id, idList))),
      db
        .select({
          issueId: issueComments.issueId,
          myLastCommentAt: sql<Date | null>`
            MAX(CASE WHEN ${issueComments.authorUserId} = ${viewerUserId} AND ${directHumanCommentCondition()}
              THEN ${issueComments.createdAt} END)
          `,
        })
        .from(issueComments)
        .where(and(
          eq(issueComments.companyId, companyId),
          inArray(issueComments.issueId, idList),
        ))
        .groupBy(issueComments.issueId),
      db
        .select({
          issueId: issueReadStates.issueId,
          myLastReadAt: issueReadStates.lastReadAt,
        })
        .from(issueReadStates)
        .where(and(
          eq(issueReadStates.companyId, companyId),
          eq(issueReadStates.userId, viewerUserId),
          inArray(issueReadStates.issueId, idList),
        )),
    ]);

    const commentByIssueId = new Map(commentRows.map((row) => [row.issueId, row.myLastCommentAt]));
    const readByIssueId = new Map(readRows.map((row) => [row.issueId, row.myLastReadAt]));
    const touchTimes = new Map<string, Date | null>();
    for (const row of issueRows) {
      const ctx = deriveIssueUserContext(row, viewerUserId, {
        isUnreadForMe: false,
        myLastCommentAt: commentByIssueId.get(row.id) ?? null,
        myLastReadAt: readByIssueId.get(row.id) ?? null,
        lastExternalCommentAt: null,
      });
      touchTimes.set(row.id, ctx.myLastTouchAt);
    }
    return touchTimes;
  }

  /**
   * 1. Side-by-side `boardMine` + `agentMine` views + `terminalIssueActions`.
   */
  router.get("/viewer-audit/companies/:targetCompanyId/inbox/mine", async (req, res) => {
    const auth = await authorizeViewerAudit(req, res);
    if (!auth) return;

    const parsed = inboxMineQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      deny(res, 400, "Invalid query parameters; only viewerUserId and optional status are accepted");
      return;
    }
    if (parsed.data.status !== undefined) {
      const statuses = parseStatusCsv(parsed.data.status);
      if (!statuses || statuses.length === 0) {
        deny(res, 400, "status must be a comma-separated list of valid issue statuses");
        return;
      }
    }

    const { targetCompanyId, viewerUserId, viewerActor } = auth;
    const [readCondition, approvalReadCondition, companyScopeDecision] = await Promise.all([
      issueReadSqlCondition(db, viewerActor),
      approvalReadSqlCondition(db, viewerActor),
      authz.decide({
        actor: viewerActor,
        action: "company_scope:read",
        resource: { type: "company", companyId: targetCompanyId },
      }),
    ]);
    const canReadCompanyScope = companyScopeDecision.allowed;

    const readCompact = async (filters: IssueFilters, projection: "index" | "rows"): Promise<CompactIssue[]> => {
      const rawRows = await issuesSvc.list(targetCompanyId, filters);
      const visibleRows = canReadCompanyScope
        ? rawRows
        : await filterIssuesForViewer(viewerActor, rawRows);
      if (projection === "index") {
        return visibleRows.map((issue) => ({ ...toCompactIssue(issue), listProjection: "index" as const }));
      }
      const issueIds = visibleRows.map((issue) => issue.id);
      const [interruptions, handoffStates, recoveryActionByIssue] = await Promise.all([
        taskInterruptionPresentations(db, targetCompanyId, visibleRows),
        listSuccessfulRunHandoffStates(db, targetCompanyId, issueIds),
        recoveryActionsSvc.listActiveForIssues(targetCompanyId, issueIds),
      ]);
      return visibleRows.map((issue) => ({
        ...toCompactIssue({
          ...issue,
          activeRecoveryAction: recoveryActionByIssue.get(issue.id) ?? null,
          interruption: interruptions.get(issue.id) ?? null,
          successfulRunHandoff: handoffStates.get(issue.id) ?? null,
        }),
        listProjection: "rows" as const,
      }));
    };

    const boardMineFilters: IssueFilters = {
      readCondition,
      touchedByUserId: viewerUserId,
      touchedCandidates: "participation",
      inboxArchivedByUserId: viewerUserId,
      status: INBOX_MINE_ACTIVE_ISSUE_STATUS_FILTER,
      listProjection: "index",
      sortField: "updated",
      sortDir: "desc",
      limit: 100,
      includeRoutineExecutions: true,
      includeLiveDescendantSummary: true,
    };

    const agentMineStatus = parsed.data.status ?? INBOX_MINE_ACTIVE_ISSUE_STATUS_FILTER;

    const [boardMinePayload, rawAgentMine] = await Promise.all([
      readInboxMine({
        loadIssues: () => readCompact(boardMineFilters, "index"),
        loadFailures: async () => {
          if (!canReadCompanyScope) {
            throw new HttpError(403, "Run telemetry is outside this actor's authorization boundary");
          }
          const runs = latestFailedRunsByAgent(
            await heartbeat.list(targetCompanyId, undefined, 200, { summary: true }),
          );
          const decisions = await getHeartbeatRunReadDecisions(db, authz, viewerActor, runs);
          return runRedactions.redactForRuns(
            targetCompanyId,
            runs.map((run, index) => (decisions[index] ? run : redactHeartbeatRunListRow(run))),
            viewerUserId,
          );
        },
        loadContext: (ids, projection) =>
          readCompact(
            {
              readCondition,
              issueIds: ids,
              listProjection: projection,
              sortField: "id",
              sortDir: "asc",
              limit: 100,
              includeRoutineExecutions: true,
            },
            projection,
          ),
        sourceError: (error, source) => {
          logger.warn({ err: error, companyId: targetCompanyId, source }, "viewer audit inbox source read failed");
          return {
            status: error instanceof HttpError ? error.status : 503,
            message:
              error instanceof HttpError && error.status < 500
                ? error.message
                : source === "failures"
                  ? "Could not load failed runs"
                  : "Could not load task context",
          };
        },
      }),
      issuesSvc.list(targetCompanyId, {
        readCondition,
        touchedByUserId: viewerUserId,
        inboxArchivedByUserId: viewerUserId,
        status: agentMineStatus,
        limit: ISSUE_LIST_DEFAULT_LIMIT,
      }),
    ]);

    const boardMine = { companyId: targetCompanyId, userId: viewerUserId, ...boardMinePayload };
    const filteredAgentMine = (await filterIssuesForViewer(viewerActor, rawAgentMine)).map((row) =>
      stripIssueClaimTokenHash(row as Record<string, unknown>),
    );

    const terminalIssuesById = new Map<string, { issueId: string; identifier: string | null; status: string }>();
    for (const issue of [...boardMine.issues, ...filteredAgentMine]) {
      const status = String(issue.status ?? "");
      if (status !== "done" && status !== "cancelled") continue;
      const id = String(issue.id);
      if (!terminalIssuesById.has(id)) {
        terminalIssuesById.set(id, {
          issueId: id,
          identifier: (issue.identifier as string | null | undefined) ?? null,
          status,
        });
      }
    }

    const terminalIssueIds = [...terminalIssuesById.keys()];
    let terminalIssueActions: Array<{
      issueId: string;
      identifier: string | null;
      status: string;
      actionableApprovalIds: string[];
      pendingInteractionIds: string[];
    }> = [];

    if (terminalIssueIds.length > 0) {
      const [approvalLinks, pendingInteractions] = await Promise.all([
        db
          .select({
            issueId: issueApprovals.issueId,
            approvalId: approvals.id,
          })
          .from(issueApprovals)
          .innerJoin(approvals, eq(approvals.id, issueApprovals.approvalId))
          .where(and(
            eq(issueApprovals.companyId, targetCompanyId),
            inArray(issueApprovals.issueId, terminalIssueIds),
            eq(approvals.companyId, targetCompanyId),
            inArray(approvals.status, [...ACTIONABLE_APPROVAL_STATUSES]),
            approvalReadCondition,
          )),
        db
          .select({
            issueId: issueThreadInteractions.issueId,
            interactionId: issueThreadInteractions.id,
          })
          .from(issueThreadInteractions)
          .innerJoin(issues, and(eq(issues.id, issueThreadInteractions.issueId), eq(issues.companyId, targetCompanyId)))
          .where(and(
            inArray(issues.id, terminalIssueIds),
            pendingUserRequestRowCondition(targetCompanyId, viewerUserId),
          )),
      ]);

      const approvalsByIssue = new Map<string, string[]>();
      for (const link of approvalLinks) {
        const list = approvalsByIssue.get(link.issueId) ?? [];
        list.push(link.approvalId);
        approvalsByIssue.set(link.issueId, list);
      }
      const interactionsByIssue = new Map<string, string[]>();
      for (const interaction of pendingInteractions) {
        const list = interactionsByIssue.get(interaction.issueId) ?? [];
        list.push(interaction.interactionId);
        interactionsByIssue.set(interaction.issueId, list);
      }

      terminalIssueActions = terminalIssueIds.map((issueId) => {
        const meta = terminalIssuesById.get(issueId)!;
        return {
          ...meta,
          actionableApprovalIds: [...new Set(approvalsByIssue.get(issueId) ?? [])].sort(),
          pendingInteractionIds: [...new Set(interactionsByIssue.get(issueId) ?? [])].sort(),
        };
      });
    }

    res.json({
      boardMine,
      agentMine: filteredAgentMine,
      terminalIssueActions,
    });
  });

  /**
   * 2. Board-viewer `sidebar-badges` + exact approval/unread deduplication breakdown.
   */
  router.get("/viewer-audit/companies/:targetCompanyId/sidebar-badges", async (req, res) => {
    const auth = await authorizeViewerAudit(req, res);
    if (!auth) return;

    const parsed = viewerOnlyQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      deny(res, 400, "Invalid query parameters; only viewerUserId is accepted");
      return;
    }

    const { targetCompanyId, viewerUserId, viewerActor } = auth;
    const canApproveJoins =
      Boolean(viewerActor.isInstanceAdmin) ||
      (await accessSvc.canUser(targetCompanyId, viewerUserId, "joins:approve"));

    const [visibleJoinRequests, dismissedAtByKey, issueReadCondition, approvalReadCondition] = await Promise.all([
      canApproveJoins
        ? db
            .select({
              id: joinRequests.id,
              requestType: joinRequests.requestType,
              status: joinRequests.status,
              requestingUserId: joinRequests.requestingUserId,
              requestEmailSnapshot: joinRequests.requestEmailSnapshot,
              updatedAt: joinRequests.updatedAt,
              createdAt: joinRequests.createdAt,
            })
            .from(joinRequests)
            .where(and(eq(joinRequests.companyId, targetCompanyId), eq(joinRequests.status, "pending_approval")))
            .then((rows) =>
              collapseDuplicatePendingHumanJoinRequests(rows).map(({ id, updatedAt, createdAt }) => ({
                id,
                updatedAt,
                createdAt,
              })),
            )
        : Promise.resolve([]),
      db
        .select({
          itemKey: inboxDismissals.itemKey,
          kind: inboxDismissals.kind,
          dismissedAt: inboxDismissals.dismissedAt,
          snoozedUntil: inboxDismissals.snoozedUntil,
        })
        .from(inboxDismissals)
        .where(and(eq(inboxDismissals.companyId, targetCompanyId), eq(inboxDismissals.userId, viewerUserId)))
        .then(buildDismissedAtByKey),
      issueReadSqlCondition(db, viewerActor),
      approvalReadSqlCondition(db, viewerActor),
    ]);

    const rawUnreadIssueIds = await issuesSvc.unreadInboxIssueIds(
      targetCompanyId,
      viewerUserId,
      issueReadCondition,
    );

    const [badges, pendingExecutionStageApprovalIssueIds, storedApprovalRows] = await Promise.all([
      sidebarBadgesSvc.get(targetCompanyId, {
        currentUserId: viewerUserId,
        dismissals: dismissedAtByKey,
        joinRequests: visibleJoinRequests,
        unreadIssueIds: rawUnreadIssueIds,
        approvalReadCondition,
        issueReadCondition,
        actor: viewerActor,
      }),
      listPendingExecutionStageApprovalIssueIds(db, targetCompanyId, {
        readCondition: issueReadCondition,
        dismissals: dismissedAtByKey,
      }),
      db
        .select({
          id: approvals.id,
          updatedAt: approvals.updatedAt,
          payload: approvals.payload,
        })
        .from(approvals)
        .where(and(
          eq(approvals.companyId, targetCompanyId),
          inArray(approvals.status, [...ACTIONABLE_APPROVAL_STATUSES]),
          approvalReadCondition,
        )),
    ]);

    const activeStoredApprovals = storedApprovalRows.filter(
      (row) => !isDismissed(dismissedAtByKey, `approval:${row.id}`, row.updatedAt),
    );
    const storedActionableApprovalIds = activeStoredApprovals.map((row) => row.id);

    const linkedIssueIdSet = new Set<string>();
    if (storedActionableApprovalIds.length > 0) {
      const links = await db
        .select({ issueId: issueApprovals.issueId })
        .from(issueApprovals)
        .where(and(
          eq(issueApprovals.companyId, targetCompanyId),
          inArray(issueApprovals.approvalId, storedActionableApprovalIds),
        ));
      for (const link of links) linkedIssueIdSet.add(link.issueId);
      for (const row of activeStoredApprovals) {
        const payload = row.payload;
        if (!payload || typeof payload !== "object") continue;
        for (const key of ["issueId", "sourceIssueId"] as const) {
          const val = payload[key];
          if (typeof val === "string" && isUuidLike(val)) {
            linkedIssueIdSet.add(val.toLowerCase());
          }
        }
      }
    }
    const storedActionableApprovalIssueIds = [...linkedIssueIdSet].sort();

    const unreadIssueIds = badges.unreadIssueIds ?? [];
    const executionStageSet = new Set(pendingExecutionStageApprovalIssueIds);
    const pendingApprovalOverlapWithUnreadIssueIds = unreadIssueIds.filter((id) =>
      executionStageSet.has(id),
    );

    res.json({
      badges: {
        inbox: badges.inbox,
        approvals: badges.approvals,
        failedRuns: badges.failedRuns,
        joinRequests: badges.joinRequests,
        unreadIssueIds,
      },
      breakdown: {
        pendingExecutionStageApprovalIssueIds,
        storedActionableApprovalIds,
        storedActionableApprovalIssueIds,
        pendingApprovalOverlapWithUnreadIssueIds,
      },
    });
  });

  /**
   * 3. Bounded `listIssueSummaries` + `listIssueNavigationState` board-viewer path.
   */
  router.get("/viewer-audit/companies/:targetCompanyId/issues/summaries", async (req, res) => {
    const auth = await authorizeViewerAudit(req, res);
    if (!auth) return;

    const parsed = summariesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      deny(
        res,
        400,
        `ids must contain one to ${ISSUE_SUMMARIES_MAX_IDS} comma-separated UUIDs; viewerUserId is required and navigation=true is optional`,
      );
      return;
    }

    const { targetCompanyId, viewerUserId, viewerActor } = auth;
    const readCondition = await issueReadSqlCondition(db, viewerActor);
    const rows = await listIssueSummaries(db, targetCompanyId, parsed.data.ids, readCondition);
    const visible = await filterIssuesForViewer(viewerActor, rows);
    const visibleIds = visible.map((row) => row.id);

    const [navigation, touchTimes] = await Promise.all([
      listIssueNavigationState(db, targetCompanyId, visibleIds, readCondition, viewerUserId),
      loadViewerTouchTimes(targetCompanyId, viewerUserId, visibleIds),
    ]);

    res.json(
      visible.map((row) => {
        const nav = navigation.get(row.id);
        return {
          id: row.id,
          identifier: row.identifier,
          status: row.status,
          assigneeAgentId: row.assigneeAgentId,
          assigneeUserId: row.assigneeUserId,
          parentId: row.parentId,
          isUnreadForMe: nav?.isUnreadForMe ?? false,
          isArchivedForMe: nav?.isArchivedForMe ?? false,
          myLastTouchAt: touchTimes.get(row.id) ?? null,
        };
      }),
    );
  });

  /**
   * 4. Bounded read-only sample/query of issues in `targetCompanyId` (max 50).
   */
  router.get("/viewer-audit/companies/:targetCompanyId/issues", async (req, res) => {
    const auth = await authorizeViewerAudit(req, res);
    if (!auth) return;

    const parsed = issuesListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      deny(
        res,
        400,
        `Invalid query parameters; accepted: viewerUserId (required), status (csv), agentOwned (true|false), limit (1..${MAX_AUDIT_ISSUES_LIMIT})`,
      );
      return;
    }

    const statuses = parseStatusCsv(parsed.data.status);
    if (parsed.data.status !== undefined && (!statuses || statuses.length === 0)) {
      deny(res, 400, "status must be a comma-separated list of valid issue statuses");
      return;
    }

    const limit = parsed.data.limit ?? MAX_AUDIT_ISSUES_LIMIT;
    const { targetCompanyId, viewerUserId, viewerActor } = auth;
    const [readCondition, approvalReadCondition] = await Promise.all([
      issueReadSqlCondition(db, viewerActor),
      approvalReadSqlCondition(db, viewerActor),
    ]);

    const conditions = [
      eq(issues.companyId, targetCompanyId),
      isNull(issues.hiddenAt),
      readCondition,
    ];
    if (statuses && statuses.length === 1) {
      conditions.push(eq(issues.status, statuses[0]!));
    } else if (statuses && statuses.length > 1) {
      conditions.push(inArray(issues.status, statuses));
    }
    if (parsed.data.agentOwned === "true") {
      conditions.push(agentOwnedIssueForUserCondition(viewerUserId));
    } else if (parsed.data.agentOwned === "false") {
      conditions.push(sql<boolean>`NOT (${agentOwnedIssueForUserCondition(viewerUserId)})`);
    }

    const rows = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        projectId: issues.projectId,
        parentId: issues.parentId,
        identifier: issues.identifier,
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        executionState: issues.executionState,
        updatedAt: issues.updatedAt,
        completedAt: issues.completedAt,
        cancelledAt: issues.cancelledAt,
      })
      .from(issues)
      .where(and(...conditions))
      .orderBy(desc(issues.updatedAt), desc(issues.id))
      .limit(limit);

    const visible = await filterIssuesForViewer(viewerActor, rows);
    if (visible.length === 0) {
      res.json([]);
      return;
    }

    const visibleIds = visible.map((row) => row.id);
    const [navigation, touchTimes, interactionRows, pendingForViewerRows, approvalLinkRows] = await Promise.all([
      listIssueNavigationState(db, targetCompanyId, visibleIds, readCondition, viewerUserId),
      loadViewerTouchTimes(targetCompanyId, viewerUserId, visibleIds),
      db
        .select({
          issueId: issueThreadInteractions.issueId,
          status: issueThreadInteractions.status,
        })
        .from(issueThreadInteractions)
        .where(and(
          eq(issueThreadInteractions.companyId, targetCompanyId),
          inArray(issueThreadInteractions.issueId, visibleIds),
        )),
      db
        .select({
          issueId: issueThreadInteractions.issueId,
        })
        .from(issueThreadInteractions)
        .innerJoin(issues, and(eq(issues.id, issueThreadInteractions.issueId), eq(issues.companyId, targetCompanyId)))
        .where(and(
          inArray(issues.id, visibleIds),
          pendingUserRequestRowCondition(targetCompanyId, viewerUserId),
        )),
      db
        .select({
          issueId: issueApprovals.issueId,
          status: approvals.status,
        })
        .from(issueApprovals)
        .innerJoin(approvals, eq(approvals.id, issueApprovals.approvalId))
        .where(and(
          eq(issueApprovals.companyId, targetCompanyId),
          inArray(issueApprovals.issueId, visibleIds),
          eq(approvals.companyId, targetCompanyId),
          approvalReadCondition,
        )),
    ]);

    const interactionCounts = new Map<string, { pending: number; resolved: number; pendingForViewer: number }>();
    for (const row of interactionRows) {
      const current = interactionCounts.get(row.issueId) ?? { pending: 0, resolved: 0, pendingForViewer: 0 };
      if (row.status === "pending") current.pending += 1;
      else current.resolved += 1;
      interactionCounts.set(row.issueId, current);
    }
    for (const row of pendingForViewerRows) {
      const current = interactionCounts.get(row.issueId) ?? { pending: 0, resolved: 0, pendingForViewer: 0 };
      current.pendingForViewer += 1;
      interactionCounts.set(row.issueId, current);
    }

    const approvalCounts = new Map<string, { actionable: number; resolved: number }>();
    for (const row of approvalLinkRows) {
      const current = approvalCounts.get(row.issueId) ?? { actionable: 0, resolved: 0 };
      if (row.status === "pending" || row.status === "revision_requested") current.actionable += 1;
      else current.resolved += 1;
      approvalCounts.set(row.issueId, current);
    }

    res.json(
      visible.map((row) => {
        const nav = navigation.get(row.id);
        const interactions = interactionCounts.get(row.id) ?? { pending: 0, resolved: 0, pendingForViewer: 0 };
        const storedApprovals = approvalCounts.get(row.id) ?? { actionable: 0, resolved: 0 };
        const hasPendingExecutionStageApproval = Boolean(isPendingHumanExecutionStage(row));
        return {
          id: row.id,
          identifier: row.identifier,
          status: row.status,
          assigneeAgentId: row.assigneeAgentId,
          assigneeUserId: row.assigneeUserId,
          updatedAt: row.updatedAt,
          completedAt: row.completedAt,
          cancelledAt: row.cancelledAt,
          isUnreadForMe: nav?.isUnreadForMe ?? false,
          isArchivedForMe: nav?.isArchivedForMe ?? false,
          myLastTouchAt: touchTimes.get(row.id) ?? null,
          interactions,
          approvals: {
            actionable: storedApprovals.actionable + (hasPendingExecutionStageApproval ? 1 : 0),
            resolved: storedApprovals.resolved,
            hasPendingExecutionStageApproval,
          },
        };
      }),
    );
  });

  /**
   * 5. Bounded, redacted read-only observation of one issue for `viewerUserId`.
   */
  router.get("/viewer-audit/companies/:targetCompanyId/issues/:issueId/observation", async (req, res) => {
    const auth = await authorizeViewerAudit(req, res);
    if (!auth) return;

    const parsed = viewerOnlyQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      deny(res, 400, "Invalid query parameters; only viewerUserId is accepted");
      return;
    }

    const rawRef = ((req.params.issueId as string | undefined) ?? "").trim();
    const isUuid = isUuidLike(rawRef);
    const normalizedIdentifier = isUuid ? null : normalizeIssueReferenceIdentifier(rawRef);
    if (!isUuid && !normalizedIdentifier) {
      deny(res, 404, "Issue not found");
      return;
    }

    const { targetCompanyId, viewerUserId, viewerActor } = auth;
    const [readCondition, approvalReadCondition] = await Promise.all([
      issueReadSqlCondition(db, viewerActor),
      approvalReadSqlCondition(db, viewerActor),
    ]);

    const [issue] = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        priority: issues.priority,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        createdByAgentId: issues.createdByAgentId,
        createdByUserId: issues.createdByUserId,
        parentId: issues.parentId,
        projectId: issues.projectId,
        conversationAgentId: issues.conversationAgentId,
        executionState: issues.executionState,
        createdAt: issues.createdAt,
        updatedAt: issues.updatedAt,
        completedAt: issues.completedAt,
        cancelledAt: issues.cancelledAt,
      })
      .from(issues)
      .where(and(
        eq(issues.companyId, targetCompanyId),
        isUuid ? eq(issues.id, rawRef.toLowerCase()) : eq(issues.identifier, normalizedIdentifier!),
        isNull(issues.hiddenAt),
        readCondition,
      ))
      .limit(1);

    if (!issue) {
      deny(res, 404, "Issue not found");
      return;
    }

    const readable = await filterIssuesForViewer(viewerActor, [issue]);
    if (readable.length === 0) {
      deny(res, 404, "Issue not found");
      return;
    }

    const [navigation, touchTimes, linkedApprovals, interactions, recentComments] = await Promise.all([
      listIssueNavigationState(db, targetCompanyId, [issue.id], readCondition, viewerUserId),
      loadViewerTouchTimes(targetCompanyId, viewerUserId, [issue.id]),
      db
        .select({
          id: approvals.id,
          status: approvals.status,
          type: approvals.type,
          createdAt: approvals.createdAt,
          decidedAt: approvals.decidedAt,
          updatedAt: approvals.updatedAt,
        })
        .from(issueApprovals)
        .innerJoin(approvals, eq(approvals.id, issueApprovals.approvalId))
        .where(and(
          eq(issueApprovals.companyId, targetCompanyId),
          eq(issueApprovals.issueId, issue.id),
          eq(approvals.companyId, targetCompanyId),
          approvalReadCondition,
        ))
        .orderBy(desc(approvals.createdAt), desc(approvals.id)),
      db
        .select({
          id: issueThreadInteractions.id,
          kind: issueThreadInteractions.kind,
          status: issueThreadInteractions.status,
          addresseeUserId: issueThreadInteractions.addresseeUserId,
          addresseeAgentId: issueThreadInteractions.addresseeAgentId,
          effectiveResolverPolicy: issueThreadInteractions.effectiveResolverPolicy,
          createdAt: issueThreadInteractions.createdAt,
          resolvedAt: issueThreadInteractions.resolvedAt,
          updatedAt: issueThreadInteractions.updatedAt,
        })
        .from(issueThreadInteractions)
        .where(and(
          eq(issueThreadInteractions.companyId, targetCompanyId),
          eq(issueThreadInteractions.issueId, issue.id),
        ))
        .orderBy(desc(issueThreadInteractions.createdAt), desc(issueThreadInteractions.id))
        .limit(MAX_OBSERVATION_INTERACTIONS),
      db
        .select({
          id: issueComments.id,
          authorType: issueComments.authorType,
          authorAgentId: issueComments.authorAgentId,
          authorUserId: issueComments.authorUserId,
          derivedAuthorAgentId: issueComments.derivedAuthorAgentId,
          createdAt: issueComments.createdAt,
          isHumanAuthored: humanAuthoredCommentCondition(),
          mentionsViewer: commentMentionsUserCondition(viewerUserId),
        })
        .from(issueComments)
        .where(and(
          eq(issueComments.companyId, targetCompanyId),
          eq(issueComments.issueId, issue.id),
          isNull(issueComments.deletedAt),
        ))
        .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
        .limit(MAX_OBSERVATION_COMMENTS),
    ]);

    const nav = navigation.get(issue.id);
    const myLastTouchAt = touchTimes.get(issue.id) ?? null;
    const touchCutoffMs = myLastTouchAt?.getTime() ?? 0;
    const pendingStage = isPendingHumanExecutionStage(issue);
    const pendingExecutionStageApprovalId = pendingStage
      ? formatIssueExecutionStageApprovalId(issue.id, pendingStage.stageId)
      : null;

    const observation = await runRedactions.redactForIssue(targetCompanyId, issue.id, {
      issue: {
        id: issue.id,
        companyId: issue.companyId,
        identifier: issue.identifier,
        title: redactSensitiveText(issue.title),
        status: issue.status,
        priority: issue.priority,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        createdByAgentId: issue.createdByAgentId,
        createdByUserId: issue.createdByUserId,
        parentId: issue.parentId,
        projectId: issue.projectId,
        conversationAgentId: issue.conversationAgentId,
        executionState: issue.executionState,
        createdAt: issue.createdAt,
        updatedAt: issue.updatedAt,
        completedAt: issue.completedAt,
        cancelledAt: issue.cancelledAt,
        isUnreadForMe: nav?.isUnreadForMe ?? false,
        isArchivedForMe: nav?.isArchivedForMe ?? false,
        myLastTouchAt,
      },
      approvals: linkedApprovals,
      pendingExecutionStageApprovalId,
      interactions,
      comments: recentComments.map((comment) => ({
        id: comment.id,
        authorType: comment.authorType,
        authorAgentId: comment.authorAgentId,
        authorUserId: comment.authorUserId,
        derivedAuthorAgentId: comment.derivedAuthorAgentId,
        createdAt: comment.createdAt,
        isHumanAuthored: Boolean(comment.isHumanAuthored),
        mentionsViewer: Boolean(comment.mentionsViewer),
        authoredAfterMyLastTouchAt: comment.createdAt.getTime() > touchCutoffMs,
      })),
    });

    res.json(observation);
  });

  return router;
}

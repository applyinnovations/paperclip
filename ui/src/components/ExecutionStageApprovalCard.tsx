import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ArrowRight,
  ArrowUpRight,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Clock,
  Eye,
  FolderKanban,
  GitCommitHorizontal,
  GitPullRequest,
  Loader2,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import {
  isIssueExecutionStageApprovalPayload,
  type Agent,
  type Approval,
  type IssueExecutionStageApprovalPayload,
} from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { approvalsApi, type ExecutionStageFence } from "../api/approvals";
import { ApiError } from "../api/client";
import { describeError } from "../api/errors";
import { useToastActions } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { timeAgo } from "../lib/timeAgo";
import { cn } from "../lib/utils";
import {
  deriveApprovalHeadline,
  getApprovalReadiness,
  getPullRequestCiState,
  PR_RESOLVED_NEXT_STEP,
  type PullRequestCiState,
  reviewedCommitUrl,
  selectTargetPullRequest,
  splitApprovalBrief,
} from "../lib/approval-board";
import { MarkdownBody } from "./MarkdownBody";
import { Badge } from "./ui/badge";
import { Button, buttonVariants } from "./ui/button";
import { Card } from "./ui/card";
import { Textarea } from "./ui/textarea";

export type ExecutionStageApprovalAction = "approve" | "request_changes";

/**
 * Every approval — including Board execution-stage approvals — is decided on
 * the Approvals page, so links always target `/approvals/<id>`.
 */
export function getApprovalDetailPath(approval: Pick<Approval, "id">): string {
  return `/approvals/${approval.id}`;
}

const PR_STATUS_CLASSES: Record<string, string> = {
  merged: "border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300",
  closed: "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300",
  failed: "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300",
  draft: "border-border/70 bg-muted/40 text-muted-foreground",
  changes_requested: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  approved: "border-green-500/40 bg-green-500/10 text-green-700 dark:text-green-300",
};

function formatPrStatus(status: string): string {
  if (status === "active" || status === "ready_for_review") return "Open";
  return status.charAt(0).toUpperCase() + status.slice(1).replace(/_/g, " ");
}

const PR_CI_PILLS: Record<PullRequestCiState, { label: string; className: string }> = {
  passing: {
    label: "CI green",
    className: "border-green-500/40 bg-green-500/10 text-green-700 dark:text-green-300",
  },
  failing: {
    label: "CI failing",
    className: "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300",
  },
  pending: {
    label: "CI pending",
    className: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
  missing: {
    label: "No CI",
    className: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
  conflicted: {
    label: "Merge conflicts",
    className: "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300",
  },
  unknown: {
    label: "CI unknown",
    className: "border-border/70 bg-muted/40 text-muted-foreground",
  },
};

const PRIORITY_BADGE_CLASSES: Record<string, string> = {
  critical: "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300",
  high: "border-orange-500/40 bg-orange-500/10 text-orange-700 dark:text-orange-300",
  medium: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  low: "border-border/70 bg-muted/40 text-muted-foreground",
};

export interface ExecutionStageApprovalCardProps {
  approval: Approval;
  agents?: ReadonlyArray<Pick<Agent, "id" | "name">>;
  /** Set true when rendered inside an existing Inbox/Attention card container. */
  embedded?: boolean;
  /** Optional left-side footer slot (e.g. AttentionQueueRow expand toggle). */
  footerSlot?: ReactNode;
  onResolved?: (action: ExecutionStageApprovalAction, resolved: Approval) => void;
  /** Called as soon as a decision is sent, before the server answers (optimistic UI). */
  onDecisionStart?: (action: ExecutionStageApprovalAction) => void;
  /** Called when a sent decision fails, so an optimistic UI can roll back. */
  onDecisionError?: (action: ExecutionStageApprovalAction) => void;
  className?: string;
}

export function ExecutionStageApprovalCard({
  approval,
  agents,
  embedded = false,
  footerSlot,
  onResolved,
  onDecisionStart,
  onDecisionError,
  className,
}: ExecutionStageApprovalCardProps) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [note, setNote] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [auditOpen, setAuditOpen] = useState(false);

  const rawPayload = approval.payload as Record<string, unknown> | null;
  const payload: IssueExecutionStageApprovalPayload | null = isIssueExecutionStageApprovalPayload(rawPayload)
    ? rawPayload
    : null;
  const isApprovalStage = payload?.stageType === "approval";

  function resolveActorLabel(actor: IssueExecutionStageApprovalPayload["requestedBy"]) {
    if (!actor) return null;
    if (actor.name) return actor.name;
    if (actor.type === "agent") {
      return agents?.find((a) => a.id === actor.id)?.name ?? "Agent";
    }
    return "Board member";
  }

  const returnAssigneeLabel = resolveActorLabel(payload?.returnAssignee ?? null);

  const decisionMutation = useMutation({
    mutationFn: (action: ExecutionStageApprovalAction) => {
      const trimmed = note.trim();
      const fence: ExecutionStageFence | undefined = payload
        ? {
            expectedExecutionStageId: payload.stageId,
            ...(payload.stageAttemptId !== undefined
              ? { expectedExecutionStageAttemptId: payload.stageAttemptId }
              : {}),
          }
        : undefined;
      if (action === "request_changes") {
        return approvalsApi.requestRevision(approval.id, trimmed, fence);
      }
      return approvalsApi.approve(approval.id, trimmed || undefined, fence);
    },
    onMutate: (action) => {
      setErrorMessage(null);
      onDecisionStart?.(action);
    },
    onSuccess: (resolved, action) => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.approvals.list(approval.companyId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.approvals.detail(approval.id),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.sidebarBadges(approval.companyId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.attention(approval.companyId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.issues.list(approval.companyId),
      });
      if (payload) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.issues.detail(payload.issueId),
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.issues.comments(payload.issueId),
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.issues.activity(payload.issueId),
        });
      }
      setNote("");
      setErrorMessage(null);
      pushToast({
        title:
          action === "approve"
            ? isApprovalStage
              ? "Board approval recorded."
              : "Review approved."
            : returnAssigneeLabel
              ? `Changes requested — returned to ${returnAssigneeLabel}.`
              : "Changes requested — returned to assignee.",
        tone: "success",
      });
      onResolved?.(action, resolved);
    },
    onError: (err, action) => {
      const described = describeError(err, {
        action:
          action === "approve" ? "approve this request" : "request changes on this issue",
      });
      setErrorMessage(described.body);
      onDecisionError?.(action);
      if (err instanceof ApiError && err.status === 409) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.approvals.list(approval.companyId),
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.approvals.detail(approval.id),
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.sidebarBadges(approval.companyId),
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.attention(approval.companyId),
        });
        if (payload) {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.issues.detail(payload.issueId),
          });
        }
      }
      pushToast({
        title:
          action === "approve" ? "Could not approve" : "Could not request changes",
        body: described.body,
        tone: "error",
      });
    },
  });

  if (!payload) return null;

  const StageIcon = isApprovalStage ? ShieldCheck : Eye;
  const issueHref = `/issues/${encodeURIComponent(payload.identifier ?? payload.issueId)}`;
  const requesterLabel = resolveActorLabel(payload.requestedBy);
  const reviewerLabel =
    payload.latestReview?.actorAgentName ??
    (payload.latestReview?.actorAgentId
      ? (agents?.find((a) => a.id === payload.latestReview?.actorAgentId)?.name ?? "Code Reviewer")
      : payload.latestReview?.actorUserId
        ? "Board member"
        : null);
  const { headline, isWrapper } = deriveApprovalHeadline(payload);
  const { target: targetPr, related: relatedPrs } = selectTargetPullRequest(payload);
  const reviewedShaUrl = reviewedCommitUrl(targetPr, payload.latestReview?.reviewedSha);
  const readiness = getApprovalReadiness(approval);
  const liveTargetState = targetPr?.live?.state;
  const targetPrStatus =
    liveTargetState && liveTargetState !== "open" && liveTargetState !== "unknown"
      ? liveTargetState
      : (targetPr?.status ?? null);
  const nextStepSummary = readiness.prResolved ? PR_RESOLVED_NEXT_STEP : payload.nextStepSummary;

  const pending = decisionMutation.isPending;
  const runningAction = pending ? decisionMutation.variables : null;
  const noteEmpty = note.trim().length === 0;
  const canResolve =
    approval.status === "pending" || approval.status === "revision_requested";
  const briefParts = splitApprovalBrief(
    payload.latestReview?.body?.trim() || payload.description?.trim() || null,
  );
  const briefHeading = payload.latestReview
    ? payload.latestReview.outcome === "changes_requested"
      ? reviewerLabel
        ? `Escalated changes requested by ${reviewerLabel}`
        : "Escalated changes requested"
      : "Board Approval Brief"
    : "Issue summary";

  const content = (
    <div
      data-testid="execution-stage-approval-card"
      data-approval-id={approval.id}
      data-issue-id={payload.issueId}
      className={cn("space-y-4", className)}
    >
      {/* Header: stage kind, identifier, priority, project, status */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge
              variant="outline"
              className="gap-1 border-border/70 bg-background/70 px-2 py-0.5 text-(length:--text-micro) font-medium uppercase tracking-(--tracking-label) text-foreground"
            >
              <StageIcon className="h-3 w-3" aria-hidden="true" />
              {isApprovalStage ? "Board Approval" : "Review Required"}
            </Badge>
            {payload.identifier && (
              <Badge
                variant="outline"
                className="border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-(length:--text-micro) font-medium text-foreground"
              >
                {payload.identifier}
              </Badge>
            )}
            <Badge
              variant="outline"
              className={cn(
                "px-2 py-0.5 text-(length:--text-micro) font-medium capitalize",
                PRIORITY_BADGE_CLASSES[payload.priority] ?? PRIORITY_BADGE_CLASSES.low,
              )}
            >
              {payload.priority}
            </Badge>
            {payload.projectName && (
              <Badge
                variant="outline"
                className="gap-1 border-border/70 bg-background/70 px-2 py-0.5 text-(length:--text-micro) text-muted-foreground"
              >
                <FolderKanban className="h-3 w-3" aria-hidden="true" />
                {payload.projectName}
              </Badge>
            )}
          </div>

          <h3
            className="text-base font-semibold leading-6 text-foreground"
            data-testid="approval-headline"
            title={isWrapper ? payload.title : undefined}
          >
            {headline}
          </h3>

          {/* Target PR (with live state) + any other PRs the brief mentions */}
          {targetPr && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="approval-pr-badges">
              <a
                href={targetPr.url}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="approval-target-pr"
                className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
              >
                <GitPullRequest className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                <span className="font-mono">
                  {targetPr.repository && targetPr.number
                    ? `${targetPr.repository}#${targetPr.number}`
                    : targetPr.title}
                </span>
                <ArrowUpRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
              </a>
              {targetPrStatus && (
                <Badge
                  variant="outline"
                  data-testid="approval-target-pr-status"
                  className={cn(
                    "px-2 py-0.5 text-(length:--text-micro) font-medium",
                    PR_STATUS_CLASSES[targetPrStatus] ??
                      "border-green-500/40 bg-green-500/10 text-green-700 dark:text-green-300",
                  )}
                >
                  {formatPrStatus(targetPrStatus)}
                </Badge>
              )}
              {!readiness.prResolved && (
                <Badge
                  variant="outline"
                  data-testid="approval-target-pr-ci"
                  data-ci-state={getPullRequestCiState(targetPr)}
                  className={cn(
                    "px-2 py-0.5 text-(length:--text-micro) font-medium",
                    PR_CI_PILLS[getPullRequestCiState(targetPr)].className,
                  )}
                >
                  {PR_CI_PILLS[getPullRequestCiState(targetPr)].label}
                </Badge>
              )}
              {targetPr.live && (targetPr.live.additions !== null || targetPr.live.deletions !== null) && (
                <span className="font-mono text-xs text-muted-foreground" data-testid="approval-target-pr-diff">
                  <span className="text-green-700 dark:text-green-400">+{targetPr.live.additions ?? 0}</span>{" "}
                  <span className="text-red-700 dark:text-red-400">−{targetPr.live.deletions ?? 0}</span>
                  {targetPr.live.changedFiles !== null && ` · ${targetPr.live.changedFiles} files`}
                </span>
              )}
              {relatedPrs.length > 0 && (
                <span
                  className="inline-flex flex-wrap items-center gap-1 text-xs text-muted-foreground"
                  data-testid="approval-related-prs"
                >
                  <span>Also mentions</span>
                  {relatedPrs.map((pr) => (
                    <a
                      key={pr.url}
                      href={pr.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-mono underline-offset-2 hover:text-foreground hover:underline"
                    >
                      {pr.repository && pr.number ? `${pr.repository}#${pr.number}` : pr.title}
                    </a>
                  ))}
                </span>
              )}
            </div>
          )}

          {readiness.readiness === "blocked" && readiness.reason && (
            <div
              className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-200"
              data-testid="approval-blocked-reason"
            >
              <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
              {readiness.reason}
            </div>
          )}

          {/* Context metadata strip */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {requesterLabel && (
              <span>
                Author: <span className="font-medium text-foreground/90">{requesterLabel}</span>
              </span>
            )}
            {reviewerLabel && (
              <span>
                Reviewed by:{" "}
                <span className="font-medium text-foreground/90">{reviewerLabel}</span>
                {payload.latestReview?.createdAt
                  ? ` ${timeAgo(payload.latestReview.createdAt)}`
                  : ""}
              </span>
            )}
            {payload.latestReview?.reviewedSha &&
              (reviewedShaUrl ? (
                <a
                  href={reviewedShaUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-mono text-foreground/90 underline-offset-2 hover:text-foreground hover:underline"
                  title={`Reviewed-SHA: ${payload.latestReview.reviewedSha}`}
                  data-testid="approval-reviewed-sha"
                >
                  <GitCommitHorizontal className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                  {payload.latestReview.reviewedSha.slice(0, 7)}
                  <ArrowUpRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                </a>
              ) : (
                <span
                  className="inline-flex items-center gap-1 font-mono text-foreground/90"
                  title={`Reviewed-SHA: ${payload.latestReview.reviewedSha}`}
                  data-testid="approval-reviewed-sha"
                >
                  <GitCommitHorizontal className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                  {payload.latestReview.reviewedSha.slice(0, 7)}
                </span>
              ))}
            <span>Waiting {timeAgo(approval.createdAt)}</span>
          </div>
        </div>

        {!embedded && (
          <div className="shrink-0">
            <div className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-background/80 px-2.5 py-1 text-xs text-muted-foreground">
              <Clock className="h-3.5 w-3.5 text-yellow-600 dark:text-yellow-400" aria-hidden="true" />
              <span className="capitalize">{approval.status.replace(/_/g, " ")}</span>
            </div>
          </div>
        )}
      </div>

      {/* Concise Board Approval Brief; technical audit trail is collapsed */}
      {briefParts && (
        <div
          className="rounded-lg border border-border/70 bg-muted/25 px-3.5 py-3 space-y-1.5"
          data-testid="approval-review-brief"
        >
          <p className="text-(length:--text-micro) font-medium uppercase tracking-(--tracking-label) text-muted-foreground">
            {briefHeading}
          </p>
          <MarkdownBody className="text-sm leading-6 text-foreground/95">
            {briefParts.brief}
          </MarkdownBody>
          {briefParts.audit && (
            <div className="border-t border-border/60 pt-2">
              <button
                type="button"
                className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                aria-expanded={auditOpen}
                onClick={() => setAuditOpen((open) => !open)}
                data-testid="approval-audit-toggle"
              >
                <ChevronRight
                  className={cn("h-3.5 w-3.5 transition-transform", auditOpen && "rotate-90")}
                  aria-hidden="true"
                />
                Technical audit &amp; checks
              </button>
              {auditOpen && (
                <div data-testid="approval-audit" className="pt-2">
                  <MarkdownBody className="text-xs leading-5 text-muted-foreground">
                    {briefParts.audit}
                  </MarkdownBody>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* What happens next on approval */}
      {nextStepSummary && (
        <div
          className="flex items-start gap-2 rounded-lg border border-border/60 bg-background/60 px-3 py-2 text-xs text-muted-foreground"
          data-testid="approval-next-step"
        >
          <ArrowRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-foreground/70" aria-hidden="true" />
          <span>
            <span className="font-medium text-foreground">On approval:</span>{" "}
            {nextStepSummary}
          </span>
        </div>
      )}

      {/* Inline decision controls */}
      {canResolve && (
        <div className="space-y-3 border-t border-border/60 pt-3">
          <Textarea
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="Add a note — optional to approve, required to request changes…"
            className="min-h-16 text-sm"
            data-testid="execution-stage-approval-note"
            disabled={pending}
          />

          {errorMessage && (
            <p role="alert" className="text-xs text-destructive">
              {errorMessage}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {footerSlot}
              <Link
                to={issueHref}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="approval-open-issue"
                className={cn(
                  buttonVariants({ variant: "ghost", size: "sm" }),
                  "h-auto px-2 py-1 text-xs text-muted-foreground",
                )}
              >
                Open issue
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Link>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {payload.canRequestChanges && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="border-amber-400/70 text-amber-900 hover:bg-amber-100 dark:border-amber-500/50 dark:text-amber-100 dark:hover:bg-amber-500/15"
                  disabled={pending || noteEmpty}
                  title={noteEmpty ? "Add a note to request changes" : undefined}
                  onClick={() => decisionMutation.mutate("request_changes")}
                  data-testid="execution-stage-approval-request-changes"
                >
                  {runningAction === "request_changes" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  Request changes
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                className="bg-green-700 text-white hover:bg-green-600"
                disabled={pending}
                onClick={() => decisionMutation.mutate("approve")}
                data-testid="execution-stage-approval-approve"
              >
                {runningAction === "approve" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                Approve
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  if (embedded) return content;

  return <Card className="block border-border/70 p-4">{content}</Card>;
}

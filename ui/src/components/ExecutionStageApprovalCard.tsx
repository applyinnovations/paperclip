import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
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
  parseIssueExecutionStageApprovalId,
  type Agent,
  type Approval,
  type IssueExecutionStageApprovalPayload,
} from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { approvalsApi } from "../api/approvals";
import { describeError } from "../api/errors";
import { useToastActions } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { timeAgo } from "../lib/timeAgo";
import { cn } from "../lib/utils";
import { MarkdownBody } from "./MarkdownBody";
import { Badge } from "./ui/badge";
import { Button, buttonVariants } from "./ui/button";
import { Card } from "./ui/card";
import { Textarea } from "./ui/textarea";

export type ExecutionStageApprovalAction = "approve" | "request_changes";

export function getApprovalDetailPath(
  approval: Pick<Approval, "id" | "type" | "payload">,
): string {
  if (approval.type === "issue_execution_stage") {
    const rawPayload = approval.payload as Record<string, unknown> | null;
    if (isIssueExecutionStageApprovalPayload(rawPayload)) {
      return `/issues/${encodeURIComponent(rawPayload.identifier ?? rawPayload.issueId)}`;
    }
    const parsed = parseIssueExecutionStageApprovalId(approval.id);
    if (parsed) {
      return `/issues/${encodeURIComponent(parsed.issueId)}`;
    }
  }
  return `/approvals/${approval.id}`;
}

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
  className?: string;
}

export function ExecutionStageApprovalCard({
  approval,
  agents,
  embedded = false,
  footerSlot,
  onResolved,
  className,
}: ExecutionStageApprovalCardProps) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [note, setNote] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const rawPayload = approval.payload as Record<string, unknown> | null;
  if (!isIssueExecutionStageApprovalPayload(rawPayload)) {
    return null;
  }
  const payload: IssueExecutionStageApprovalPayload = rawPayload;

  const isApprovalStage = payload.stageType === "approval";
  const StageIcon = isApprovalStage ? ShieldCheck : Eye;
  const issueHref = `/issues/${encodeURIComponent(payload.identifier ?? payload.issueId)}`;

  const resolveActorLabel = (actor: IssueExecutionStageApprovalPayload["requestedBy"]) => {
    if (!actor) return null;
    if (actor.name) return actor.name;
    if (actor.type === "agent") {
      return agents?.find((a) => a.id === actor.id)?.name ?? "Agent";
    }
    return "Board member";
  };

  const requesterLabel = resolveActorLabel(payload.requestedBy);
  const reviewerLabel =
    payload.latestReview?.actorAgentName ??
    (payload.latestReview?.actorAgentId
      ? (agents?.find((a) => a.id === payload.latestReview?.actorAgentId)?.name ?? "Code Reviewer")
      : payload.latestReview?.actorUserId
        ? "Board member"
        : null);
  const returnAssigneeLabel = resolveActorLabel(payload.returnAssignee);

  const decisionMutation = useMutation({
    mutationFn: (action: ExecutionStageApprovalAction) => {
      const trimmed = note.trim();
      if (action === "request_changes") {
        return approvalsApi.requestRevision(approval.id, trimmed);
      }
      return approvalsApi.approve(approval.id, trimmed || undefined);
    },
    onMutate: () => {
      setErrorMessage(null);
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
      void queryClient.invalidateQueries({
        queryKey: queryKeys.issues.detail(payload.issueId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.issues.comments(payload.issueId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.issues.activity(payload.issueId),
      });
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
      pushToast({
        title:
          action === "approve" ? "Could not approve" : "Could not request changes",
        body: described.body,
        tone: "error",
      });
    },
  });

  const pending = decisionMutation.isPending;
  const runningAction = pending ? decisionMutation.variables : null;
  const noteEmpty = note.trim().length === 0;
  const canResolve =
    approval.status === "pending" || approval.status === "revision_requested";
  const briefMarkdown = payload.latestReview?.body?.trim() || payload.description?.trim() || null;
  const briefHeading = payload.latestReview
    ? payload.latestReview.outcome === "changes_requested"
      ? reviewerLabel
        ? `Escalated changes requested by ${reviewerLabel}`
        : "Escalated changes requested"
      : reviewerLabel
        ? `Review brief from ${reviewerLabel}`
        : "Code Reviewer brief"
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

          <h3 className="text-base font-semibold leading-6 text-foreground">
            {payload.title}
          </h3>

          {/* Linked PR badges */}
          {payload.pullRequests.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="approval-pr-badges">
              {payload.pullRequests.map((pr) => (
                <a
                  key={pr.url}
                  href={pr.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-muted/40 px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                >
                  <GitPullRequest className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                  <span className="font-mono">
                    {pr.repository && pr.number ? `${pr.repository}#${pr.number}` : pr.title}
                  </span>
                  <ArrowUpRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                </a>
              ))}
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
            {payload.latestReview?.reviewedSha && (
              <span
                className="inline-flex items-center gap-1 font-mono text-foreground/90"
                title={`Reviewed-SHA: ${payload.latestReview.reviewedSha}`}
                data-testid="approval-reviewed-sha"
              >
                <GitCommitHorizontal className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                {payload.latestReview.reviewedSha.slice(0, 7)}
              </span>
            )}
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

      {/* Board Approval Brief / Latest Review Decision rendered as Markdown */}
      {briefMarkdown && (
        <div
          className="rounded-lg border border-border/70 bg-muted/25 px-3.5 py-3 space-y-1.5"
          data-testid="approval-review-brief"
        >
          <p className="text-(length:--text-micro) font-medium uppercase tracking-(--tracking-label) text-muted-foreground">
            {briefHeading}
          </p>
          <MarkdownBody className="text-sm leading-6 text-foreground/95">
            {briefMarkdown}
          </MarkdownBody>
        </div>
      )}

      {/* What happens next on approval */}
      {payload.nextStepSummary && (
        <div
          className="flex items-start gap-2 rounded-lg border border-border/60 bg-background/60 px-3 py-2 text-xs text-muted-foreground"
          data-testid="approval-next-step"
        >
          <ArrowRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-foreground/70" aria-hidden="true" />
          <span>
            <span className="font-medium text-foreground">On approval:</span>{" "}
            {payload.nextStepSummary}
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

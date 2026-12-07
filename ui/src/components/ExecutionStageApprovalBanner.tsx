import { ArrowRight, Eye, ShieldCheck } from "lucide-react";
import { formatIssueExecutionStageApprovalId, type Issue } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { cn } from "../lib/utils";
import { getApprovalDetailPath } from "./ExecutionStageApprovalCard";

type BannerIssue = Pick<Issue, "id" | "executionState">;

/**
 * Returns the approval-card id for the issue's pending Board/user execution
 * stage, or null when no human approval/review stage is waiting.
 */
export function getPendingExecutionStageApprovalId(issue: BannerIssue | null | undefined): string | null {
  const state = issue?.executionState;
  if (!issue || !state || state.status !== "pending") return null;
  if (state.currentStageType !== "approval" && state.currentStageType !== "review") return null;
  if (state.currentParticipant?.type !== "user" || !state.currentStageId) return null;
  // An agent review loop that ran out of rounds and fell back to a human is
  // their assigned task, not an approval card (mirrors the server projection).
  if (
    state.currentStageType === "review" &&
    state.lastDecisionOutcome === "changes_requested" &&
    (state.changesRequestedCount ?? 0) > 0
  ) {
    return null;
  }
  return formatIssueExecutionStageApprovalId(issue.id, state.currentStageId);
}

export interface ExecutionStageApprovalBannerProps {
  issue: BannerIssue;
  currentUserId: string | null | undefined;
  className?: string;
}

/**
 * Compact pointer from the Issue Detail page to the issue's approval card.
 * Board decisions are made only on the Approvals page — never inline here.
 */
export function ExecutionStageApprovalBanner({ issue, currentUserId, className }: ExecutionStageApprovalBannerProps) {
  const approvalId = getPendingExecutionStageApprovalId(issue);
  if (!approvalId) return null;
  const state = issue.executionState!;
  const isApproval = state.currentStageType === "approval";
  const isMine = Boolean(
    currentUserId && state.currentParticipant?.type === "user" && state.currentParticipant.userId === currentUserId,
  );
  const Icon = isApproval ? ShieldCheck : Eye;
  const title = isApproval ? "Board approval required" : "Board review required";
  return (
    <div
      data-testid="execution-stage-approval-banner"
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-400/60 bg-amber-50/70 px-3 py-2 text-sm dark:border-amber-500/40 dark:bg-amber-500/10",
        className,
      )}
    >
      <span className="inline-flex items-center gap-2 font-medium text-amber-950 dark:text-amber-100">
        <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
        {title}
      </span>
      <Link
        to={getApprovalDetailPath({ id: approvalId })}
        data-testid="execution-stage-approval-banner-link"
        className="inline-flex items-center gap-1 text-xs font-medium text-amber-900 underline-offset-2 hover:underline dark:text-amber-100"
      >
        {isMine ? "Review & decide in Approvals" : "View in Approvals"}
        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
      </Link>
    </div>
  );
}

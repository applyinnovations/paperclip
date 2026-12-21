import { Counter, type Registry } from "@prometheus-io/client";

/**
 * Workspace source refusals that say nothing about the task or its project
 * configuration: another holder owns (or may still own) the repository source
 * the task needs, or the disk under it is full. They clear on their own once
 * that holder stops or space is freed, so a task blocked by them waits in the
 * runtime recovery lane and resumes automatically instead of asking the board
 * to repair repository access (`workspace-source-lock.ts`).
 */
export const TRANSIENT_WORKSPACE_SOURCE_ERRORS = [
  "workspace_source_quarantined",
  "workspace_source_reentrant",
  "workspace_source_busy",
] as const;

export type TransientWorkspaceSourceError = (typeof TRANSIENT_WORKSPACE_SOURCE_ERRORS)[number];

export type TransientWorkspaceSourceFailure = {
  /** `disk_full` when any failure is ENOSPC; otherwise the source is held. */
  kind: "disk_full" | "source_unavailable";
  reasons: Array<TransientWorkspaceSourceError | "ENOSPC">;
  projectWorkspaceIds: string[];
};

const DISK_FULL_RE = /\bENOSPC\b|no space left on device/i;
const TRANSIENT_SET = new Set<string>(TRANSIENT_WORKSPACE_SOURCE_ERRORS);

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function transientReason(error: unknown): TransientWorkspaceSourceError | "ENOSPC" | null {
  if (typeof error !== "string") return null;
  const text = error.trim();
  if (TRANSIENT_SET.has(text)) return text as TransientWorkspaceSourceError;
  return DISK_FULL_RE.test(text) ? "ENOSPC" : null;
}

/**
 * The transient source failure a `workspace_validation_failed` run reports,
 * or null. Every materialization failure must be transient: one real access or
 * configuration failure keeps the board-owned workspace validation hold.
 */
export function readTransientWorkspaceSourceFailure(resultJson: unknown): TransientWorkspaceSourceFailure | null {
  const result = record(resultJson);
  if (!result || record(result.connectionFailure)) return null;
  const validation = record(result.workspaceValidation);
  const failures = Array.isArray(validation?.materializationFailures) ? validation.materializationFailures : [];
  if (failures.length === 0) return null;
  const reasons: TransientWorkspaceSourceFailure["reasons"] = [];
  const projectWorkspaceIds: string[] = [];
  for (const entry of failures) {
    const failure = record(entry);
    if (!failure || record(failure.connectionFailure)) return null;
    const reason = transientReason(failure.error);
    if (!reason) return null;
    if (!reasons.includes(reason)) reasons.push(reason);
    if (typeof failure.projectWorkspaceId === "string" && !projectWorkspaceIds.includes(failure.projectWorkspaceId)) {
      projectWorkspaceIds.push(failure.projectWorkspaceId);
    }
  }
  return { kind: reasons.includes("ENOSPC") ? "disk_full" : "source_unavailable", reasons, projectWorkspaceIds };
}

// Process-level counters for the opt-in `/metrics` listener (process-metrics.ts).
// Labels are closed sets, never company, task or run data.
const autoResumed = new Map<string, number>();
const cyclesPrevented = new Map<string, number>();

export type WorkspaceSourceResumeTrigger = "source_recovered" | "recovery_issue_closed" | "probe";

export function recordWorkspaceSourceAutoResumed(trigger: WorkspaceSourceResumeTrigger): void {
  autoResumed.set(trigger, (autoResumed.get(trigger) ?? 0) + 1);
}

export function recordRecoveryGroupCyclePrevented(group: string): void {
  cyclesPrevented.set(group, (cyclesPrevented.get(group) ?? 0) + 1);
}

export function registerWorkspaceSourceRecoveryMetrics(registry: Registry): void {
  new Counter({
    name: "paperclip_recovery_source_quarantine_auto_resumed_total",
    help: "Tasks held by a transient workspace source failure (quarantined, busy, reentrant or disk full) that recovery resumed automatically, by trigger.",
    labelNames: ["trigger"],
    registers: [registry],
    collect() {
      this.reset();
      for (const [trigger, count] of autoResumed) this.inc({ trigger }, count);
    },
  });
  new Counter({
    name: "paperclip_recovery_group_cycle_prevented_total",
    help: "Stranded tasks kept out of a grouped runtime recovery issue because the task blocks that recovery issue (directly or transitively).",
    labelNames: ["group"],
    registers: [registry],
    collect() {
      this.reset();
      for (const [group, count] of cyclesPrevented) this.inc({ group }, count);
    },
  });
}

export function workspaceSourceRecoveryCounts() {
  return { autoResumed: Object.fromEntries(autoResumed), cyclesPrevented: Object.fromEntries(cyclesPrevented) };
}

/** Tests only. */
export function resetWorkspaceSourceRecoveryCounts(): void {
  autoResumed.clear();
  cyclesPrevented.clear();
}

/** Routing policy of a transient source hold waiting on the system lane. */
export const WORKSPACE_SOURCE_RECOVERY_WAIT_POLICY = "workspace_source_recovery_wait_v1" as const;
export const WORKSPACE_SOURCE_RECOVERY_WAIT_WAKE_POLICY_TYPE = "workspace_source_recovery_wait" as const;
export const WORKSPACE_SOURCE_RECOVERY_WAIT_NEXT_ACTION =
  "The task's repository source was held by another run, so the agent did not start. "
  + "Paperclip continues the task automatically once the source is available again; no action is needed.";

export function buildTransientWorkspaceSourceNoticeSeed(nextAction: string | null | undefined) {
  return {
    title: "Workspace source temporarily unavailable",
    tone: "warning" as const,
    body: "The task's repository source was held by another run, or its disk was full, so the agent did not start. "
      + "This is not a repository access problem, and the task keeps its assignee.",
    ...(nextAction ? { nextAction } : {}),
  };
}

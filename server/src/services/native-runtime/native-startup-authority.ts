import { issues, type Db } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";

export class NativeStartupCancelled extends Error {
  constructor(readonly code: "issue_closed_before_start" | "issue_execution_lock_changed") {
    super(code === "issue_closed_before_start"
      ? "The task closed before the agent started."
      : "The run no longer owns task execution.");
  }
}

export async function assertNativeStartupAuthority(db: Db, binding: { companyId: string; issueId: string; runId: string }) {
  const [task] = await db.select({ status: issues.status, executionRunId: issues.executionRunId })
    .from(issues).where(and(eq(issues.companyId, binding.companyId), eq(issues.id, binding.issueId)));
  if (task && ["done", "cancelled"].includes(task.status)) throw new NativeStartupCancelled("issue_closed_before_start");
  if (task?.executionRunId !== binding.runId) throw new NativeStartupCancelled("issue_execution_lock_changed");
}

// Only control-plane bind denials imply lost authority. Provider credential
// errors and transport failures still need their own failure handling.
export function nativeBindCancellation(error: unknown): NativeStartupCancelled | null {
  for (let depth = 0; depth < 6 && error instanceof Error; depth++) {
    if (error instanceof NativeStartupCancelled) return error;
    const denial = /^(?:paperclip_runner|runner_prp|native)_[a-z0-9_]+_(?:not_authorized|unauthorized|forbidden|authorization_denied)$/;
    if (denial.test(error.message) || ("code" in error && typeof error.code === "string" && denial.test(error.code))) {
      return new NativeStartupCancelled("issue_execution_lock_changed");
    }
    error = error.cause;
  }
  return null;
}

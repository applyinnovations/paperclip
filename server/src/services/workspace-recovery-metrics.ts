import { Counter } from "@prometheus-io/client";
import { logger } from "../middleware/logger.js";

export const nativeExportFallbackTotal = new Counter({
  name: "paperclip_workspace_recovery_native_export_fallback_total",
  help: "Native workspace export fallback attempts by outcome.",
  labelNames: ["outcome"],
  registers: [],
});

export function recordNativeExportFallback(source: { runId: string; actionId: string }, cause: string,
  outcome: "continued" | "settled" | "ineligible" | "failed", reason?: string) {
  nativeExportFallbackTotal.inc({ outcome });
  logger.info({ cause, runId: source.runId, actionId: source.actionId, outcome, reason }, "workspace_recovery_native_export_fallback");
}

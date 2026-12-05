import { z } from "zod";
import { parseConcurrencySchedule } from "../concurrency-schedule.js";

/** Reports a malformed `heartbeat.concurrencySchedule` on a runtimeConfig schema. */
export function addConcurrencyScheduleIssues(heartbeat: unknown, ctx: z.RefinementCtx) {
  if (heartbeat === null || typeof heartbeat !== "object" || Array.isArray(heartbeat)) return;
  const parsed = parseConcurrencySchedule((heartbeat as Record<string, unknown>).concurrencySchedule);
  if (parsed.ok) return;
  for (const issue of parsed.issues) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["heartbeat", "concurrencySchedule", ...issue.path],
      message: issue.message,
    });
  }
}

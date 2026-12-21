import { and, asc, ne, sql } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { registerDeadlineWork } from "../deadline-work.js";
import { DELIVERY_QUEUES, subscribeDeliveryWork } from "../delivery-work-notifications.js";
import { nextConcurrencyCapIncreaseAt } from "./timer-policy.js";

const SCHEDULED_AGENT_LIMIT = 10_000;

/**
 * One-shot wake at the earliest upcoming rise of any agent's scheduled
 * concurrency cap (`heartbeat.concurrencySchedule`), so queued runs start when
 * the cap rises rather than on the next unrelated event. It starts queued runs
 * only through the queue's normal claim, which keeps every admission gate.
 *
 * The deadline is recomputed after each pass, at registration (startup) and on
 * every agent timer notification, which agent configuration changes signal.
 */
export function registerConcurrencyScheduleWork(
  db: Pick<Db, "select">,
  coordinator: Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">,
  owner: {
    startNextQueuedRunForAgent(agentId: string): Promise<unknown>;
    schedulingSuppressed(): Promise<boolean>;
  },
  canRun: () => boolean,
) {
  // agentId -> when its cap next rises. Entries at or before now are due.
  let deadlines = new Map<string, number>();

  async function readDeadlines(now: Date) {
    const rows = await db.select({ id: agents.id, runtimeConfig: agents.runtimeConfig }).from(agents)
      .where(and(ne(agents.status, "terminated"),
        sql`${agents.runtimeConfig} -> 'heartbeat' -> 'concurrencySchedule' IS NOT NULL`))
      .orderBy(asc(agents.id)).limit(SCHEDULED_AGENT_LIMIT);
    const next = new Map<string, number>();
    for (const row of rows) {
      const at = nextConcurrencyCapIncreaseAt(row, now);
      if (at) next.set(row.id, at.getTime());
    }
    return next;
  }

  const work = registerDeadlineWork(coordinator, DELIVERY_QUEUES.concurrencyScheduleWakes, {
    retryMs: 30_000,
    notificationCoalesceMs: 1_000,
    canRun,
    run: async signal => {
      // A suppressed scheduler resumes queued runs itself when it reopens.
      const suppressed = await owner.schedulingSuppressed();
      const now = Date.now();
      let failure: unknown = null;
      for (const [agentId, at] of [...deadlines]) {
        if (signal.aborted || !canRun()) return;
        if (at > now) continue;
        if (!suppressed) {
          try {
            await owner.startNextQueuedRunForAgent(agentId);
          } catch (error) {
            failure ??= error;
            continue;
          }
        }
        deadlines.delete(agentId);
      }
      if (failure) throw failure;
    },
    next: async () => {
      const now = new Date();
      const pending = [...deadlines].filter(([, at]) => at <= now.getTime());
      deadlines = new Map([...pending, ...await readDeadlines(now)]);
      return deadlines.size === 0 ? null : Math.min(...deadlines.values());
    },
  });
  const unsubscribe = subscribeDeliveryWork(db, DELIVERY_QUEUES.agentTimers, work.wake);
  return {
    ...work,
    async stop() {
      unsubscribe();
      await work.stop();
    },
  };
}

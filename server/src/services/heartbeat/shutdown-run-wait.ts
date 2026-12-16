import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import { eq, inArray } from "drizzle-orm";

/**
 * Bounded "let running runs finish" phase of an ordered shutdown.
 *
 * Off by default: `PAPERCLIP_SHUTDOWN_RUN_DRAIN_TIMEOUT_SEC` unset or `0` keeps
 * the shutdown exactly as before (in-flight runs are interrupted by the
 * graceful run drain). When set, the server closes run admission and then waits,
 * for at most that long, for the runs this process is executing to finish on
 * their own, before anything they depend on (HTTP listener, workers, database)
 * stops. Whatever is still running at the deadline goes through the unchanged
 * graceful drain.
 */
export const SHUTDOWN_RUN_DRAIN_TIMEOUT_ENV = "PAPERCLIP_SHUTDOWN_RUN_DRAIN_TIMEOUT_SEC";

const DEFAULT_POLL_MS = 5_000;

export function readShutdownRunDrainTimeoutMs(env: Record<string, string | undefined>): number {
  const raw = env[SHUTDOWN_RUN_DRAIN_TIMEOUT_ENV]?.trim();
  if (!raw) return 0;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.floor(seconds * 1000);
}

export type ShutdownWaitRun = {
  id: string;
  status: string;
  runtimeMode: string | null;
  adapterType: string;
};

type ShutdownWaitLogger = {
  info(obj: object, msg: string): void;
};

export type ShutdownRunWaitDependencies = {
  /** Run ids this process is executing right now. */
  listLiveRunIds: () => string[];
  readRuns: (runIds: string[]) => Promise<ShutdownWaitRun[]>;
  /** Execution promises that settle when a run's executor finishes. */
  listExecutionPromises: () => Iterable<Promise<unknown>>;
  log: ShutdownWaitLogger;
  pollMs?: number;
  now?: () => number;
};

export type ShutdownRunWaitResult = {
  finishedDuringDrain: number;
  stillRunningAtDeadline: number;
  durationMs: number;
  finishedRunIds: string[];
  stillRunningRunIds: string[];
};

// A native paperclip_runner run is suspended, not interrupted, by the graceful
// drain and the next controller adopts it, so waiting for it saves no work.
function waitsForRun(run: ShutdownWaitRun) {
  return !(run.runtimeMode === "native" && run.adapterType === "paperclip_runner");
}

export async function waitForRunningRunsToFinish(
  deps: ShutdownRunWaitDependencies,
  input: { signal: "SIGINT" | "SIGTERM"; timeoutMs: number },
): Promise<ShutdownRunWaitResult> {
  const now = deps.now ?? Date.now;
  const pollMs = Math.max(1, deps.pollMs ?? DEFAULT_POLL_MS);
  const startedAt = now();
  const deadline = startedAt + Math.max(0, input.timeoutMs);
  const waiting = new Set<string>();
  const finishedRunIds: string[] = [];

  const readWaitable = async () => {
    const live = [...new Set(deps.listLiveRunIds())];
    if (live.length === 0) return new Set<string>();
    const rows = await deps.readRuns(live);
    return new Set(rows.filter(waitsForRun).map(run => run.id));
  };

  let current = await readWaitable();
  for (const id of current) waiting.add(id);
  deps.log.info(
    { signal: input.signal, timeoutMs: input.timeoutMs, runIds: [...waiting] },
    waiting.size > 0
      ? "run admission closed; waiting for running runs to finish before shutdown"
      : "run admission closed; no running runs to wait for before shutdown",
  );

  while (current.size > 0 && now() < deadline) {
    let timer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        ...[...deps.listExecutionPromises()].map(promise => promise.then(() => undefined, () => undefined)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - now())));
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    current = await readWaitable();
    const finished = [...waiting].filter(id => !current.has(id));
    if (finished.length > 0) {
      const statuses = new Map((await deps.readRuns(finished)).map(run => [run.id, run.status]));
      for (const runId of finished) {
        waiting.delete(runId);
        finishedRunIds.push(runId);
        deps.log.info(
          { signal: input.signal, runId, status: statuses.get(runId) ?? null, sinceWaitStartMs: now() - startedAt },
          "run finished during shutdown run drain",
        );
      }
    }
    // A run already claimed before admission closed can still begin executing.
    for (const id of current) waiting.add(id);
  }

  const result: ShutdownRunWaitResult = {
    finishedDuringDrain: finishedRunIds.length,
    stillRunningAtDeadline: current.size,
    durationMs: now() - startedAt,
    finishedRunIds,
    stillRunningRunIds: [...current],
  };
  deps.log.info(
    { signal: input.signal, timeoutMs: input.timeoutMs, ...result },
    "shutdown run drain wait complete",
  );
  return result;
}

export function createShutdownRunWait(db: Db, deps: Omit<ShutdownRunWaitDependencies, "readRuns">) {
  const readRuns = async (runIds: string[]): Promise<ShutdownWaitRun[]> => {
    if (runIds.length === 0) return [];
    return db
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        runtimeMode: heartbeatRuns.runtimeMode,
        adapterType: agents.adapterType,
      })
      .from(heartbeatRuns)
      .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
      .where(inArray(heartbeatRuns.id, runIds));
  };
  return (input: { signal: "SIGINT" | "SIGTERM"; timeoutMs: number }) =>
    waitForRunningRunsToFinish({ ...deps, readRuns }, input);
}

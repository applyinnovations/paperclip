const ACTIVE_RUN_STATUSES = new Set(["queued", "running"]);

// Return a run once it has left queued/running. Waits on the service's
// in-flight wakeups and run executions (drainActiveRunExecutions) instead of a
// wall-clock deadline, so a slow but progressing run on a loaded CI shard is
// not reported as stuck. A run that never finishes still fails the test at its
// own timeout. The macrotask covers a row update that lands just after its
// execution settles.
export async function waitForRunToSettle<T extends { status: string }>(
  heartbeat: {
    getRun(runId: string): Promise<T | null | undefined>;
    drainActiveRunExecutions(): Promise<void>;
  },
  runId: string,
): Promise<T> {
  for (;;) {
    const run = await heartbeat.getRun(runId);
    if (run && !ACTIVE_RUN_STATUSES.has(run.status)) return run;
    await heartbeat.drainActiveRunExecutions();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

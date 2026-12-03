// Fork seam (APP-1954): per-phase timing for one `queue_v1` sandbox callback
// bridge request. `sandbox-callback-bridge.ts` only marks the phase boundaries
// and calls the two reporters below; the timing and log formats live here.

/** The worker's steps for one bridge request, in order. `start` is before the
 * first step; it is never reported. */
export type BridgeRequestPhase = "start" | "stat" | "read" | "authorize" | "forward" | "respond";

/**
 * Wall-clock time per phase of one bridge request. Each `enter` closes the
 * current phase. `describe` gives the current phase and the time spent in
 * each phase so far, e.g. `phase forward, 10003ms: stat 412ms, read 455ms,
 * authorize 0ms, forward 9136ms`, so a slow or timed-out request says whether
 * the forwarded API call or a sandbox exec took the time.
 */
export interface BridgeRequestTiming {
  enter(phase: BridgeRequestPhase): void;
  elapsedMs(): number;
  describe(): string;
}

export function createBridgeRequestTiming(now: () => number = Date.now): BridgeRequestTiming {
  const startedAt = now();
  let phase: BridgeRequestPhase = "start";
  let phaseStartedAt = startedAt;
  const spent: Array<[BridgeRequestPhase, number]> = [];
  const close = (at: number) => {
    if (phase !== "start") spent.push([phase, at - phaseStartedAt]);
  };
  return {
    enter(next) {
      const at = now();
      close(at);
      phase = next;
      phaseStartedAt = at;
    },
    elapsedMs: () => now() - startedAt,
    describe() {
      const at = now();
      const phases = [...spent];
      if (phase !== "start") phases.push([phase, at - phaseStartedAt]);
      const detail = phases.map(([name, ms]) => `${name} ${ms}ms`).join(", ");
      return `phase ${phase}, ${at - startedAt}ms${detail ? `: ${detail}` : ""}`;
    },
  };
}

/**
 * A request that finished inside its budget but used half of it or more logs
 * where the time went, so a latency rise shows before requests time out.
 */
export function reportSlowBridgeRequest(fileName: string, timing: BridgeRequestTiming, budgetMs: number): void {
  if (timing.elapsedMs() < budgetMs / 2) return;
  console.warn(`[paperclip] sandbox callback bridge slow request ${fileName}: ${timing.describe()}`);
}

/**
 * The run-trace and server-log form of a failed request: the worker's message
 * plus the phase it was in and each phase's time. The caller's response keeps
 * the plain message.
 */
export function withBridgeRequestTiming(message: string, timing: BridgeRequestTiming): string {
  return `${message} (${timing.describe()})`;
}

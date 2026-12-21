import { EXTERNAL_CHAT_MESSAGE_WAKE_REASON } from "../queued-comment-delivery.js";

export const ISSUE_CONTINUATION_NEEDED_WAKE_REASON = "issue_continuation_needed";

export const RECOVERY_WAKE_REASONS: ReadonlySet<string> = new Set([
  "provider_artifact_digest_changed", "issue_recovery_action_restored",
  ISSUE_CONTINUATION_NEEDED_WAKE_REASON,
]);

export const PERSON_WAKE_REASONS: ReadonlySet<string> = new Set([
  "task_retry",
  EXTERNAL_CHAT_MESSAGE_WAKE_REASON,
]);

export const BACKGROUND_AUTOMATION_WAKE_REASONS: ReadonlySet<string> = new Set([
  "issue_monitor_due",
  "heartbeat_timer",
  "routine_triggered",
  "routine_scheduled",
]);

export const RECOVERY_BACKLOG_AGE_MS = 30 * 60_000;

export const RECOVERY_DISPATCH_SHARE = 4;

export const QUEUED_RUN_AGING_MS = 60 * 60_000;

export const OLDEST_DISPATCH_SHARE = 4;

export const CROSS_PRIORITY_AGING_MS = 6 * 60 * 60_000;

export const CROSS_PRIORITY_DISPATCH_SHARE = 6;

export type QueuedRunDispatchFacts = {
  id: string;
  createdAt: Date;
  wakeReason: string | null;
  requestedByUser: boolean;
  sourceEndedAt: Date | null;
  readinessRank: number;
  priorityRank: number;
  shareDeferred?: boolean;
  /**
   * The task, or a task above it, was created by a person, who waits on the
   * whole tree's outcome whichever wake moves it.
   */
  personTask?: boolean;
  cleanContinuation?: boolean;
  /**
   * The issue has at least one `blocks` link to a non-done, non-cancelled
   * issue. Ready unblockers rank ahead of every non-unblocker while keeping
   * existing order among themselves; dependency-blocked unblockers stay last.
   */
  isUnblocker?: boolean;
};

export type QueuedRunDispatchClass = "person" | "work" | "recovery" | "recovery_backlog";

export function isRecoveryWakeReason(reason: string | null | undefined) {
  return Boolean(reason && RECOVERY_WAKE_REASONS.has(reason));
}

function countsAsRecoveryStart(run: Pick<QueuedRunDispatchFacts, "wakeReason" | "requestedByUser">) {
  return isRecoveryWakeReason(run.wakeReason) && !run.requestedByUser;
}

export function isSystemRecoveryRun(run: Pick<QueuedRunDispatchFacts, "wakeReason" | "requestedByUser" | "cleanContinuation">) {
  return countsAsRecoveryStart(run) && !run.cleanContinuation;
}

export function isPersonRequestedRun(run: Pick<QueuedRunDispatchFacts, "wakeReason" | "requestedByUser">) {
  return run.requestedByUser || Boolean(run.wakeReason && PERSON_WAKE_REASONS.has(run.wakeReason));
}

export function isBackgroundAutomationWakeReason(reason: string | null | undefined) {
  return Boolean(reason && BACKGROUND_AUTOMATION_WAKE_REASONS.has(reason));
}

export function isBackgroundAutomationRun(run: Pick<QueuedRunDispatchFacts, "wakeReason" | "requestedByUser">) {
  return !isPersonRequestedRun(run) && isBackgroundAutomationWakeReason(run.wakeReason);
}

export function queuedRunDispatchClass(run: QueuedRunDispatchFacts, now: Date): QueuedRunDispatchClass {
  if (isSystemRecoveryRun(run)) {
    const endedAt = run.sourceEndedAt ?? run.createdAt;
    return now.getTime() - endedAt.getTime() > RECOVERY_BACKLOG_AGE_MS ? "recovery_backlog" : "recovery";
  }
  if (isPersonRequestedRun(run) || run.personTask) return "person";
  return "work";
}

// Within a severity band (`priorityRank`), person work goes first, agent work
// next, and system recovery sits below both. Cross-band promotion is bounded:
// aged recovery gets a 1-in-4 turn after 1h, and aged non-recovery work gets a
// 1-in-6 anti-starvation turn after 6h across noncritical priorities.
const CLASS_TIER: Record<QueuedRunDispatchClass, number> = { person: 0, work: 1, recovery: 2, recovery_backlog: 3 };
const NOT_READY_RANK = 3;
const CRITICAL_PRIORITY_RANK = 0;

const isReady = (run: QueuedRunDispatchFacts) => run.readinessRank < NOT_READY_RANK;
const isReadyUnblocker = (run: QueuedRunDispatchFacts) => isReady(run) && Boolean(run.isUnblocker);
const isPersonRun = (run: QueuedRunDispatchFacts, now: Date) => queuedRunDispatchClass(run, now) === "person";
const holdsRecoveryShare = (run: QueuedRunDispatchFacts) => isReady(run) && !isSystemRecoveryRun(run) && isPersonRequestedRun(run);
/** A run a person asked for, or any run on a task tree a person created. */
const isPersonWaitingRun = (run: QueuedRunDispatchFacts, now: Date) => Boolean(run.personTask) || isPersonRun(run, now);
const isOldestShareEligible = (run: QueuedRunDispatchFacts) => isReady(run) && !run.shareDeferred;

/** Lowest (most urgent) priorityRank among ready runs, or null when none are ready. */
export function highestReadyPriorityRank<T extends QueuedRunDispatchFacts>(runs: readonly T[]): number | null {
  let best = Infinity;
  for (const run of runs) {
    if (isReady(run) && run.priorityRank < best) best = run.priorityRank;
  }
  return Number.isFinite(best) ? best : null;
}

export type QueuedRunDispatchInput = {
  now: Date;
  startsSinceRecovery: number;
  startsSinceAgedRecovery?: number;
  startsSinceOldest?: number;
  startsSinceCrossPriorityAged?: number;
};

export function hasQueuedRunAged(run: Pick<QueuedRunDispatchFacts, "createdAt">, now: Date) {
  return now.getTime() - run.createdAt.getTime() >= QUEUED_RUN_AGING_MS;
}

export function hasQueuedRunCrossPriorityAged(run: Pick<QueuedRunDispatchFacts, "createdAt">, now: Date) {
  return now.getTime() - run.createdAt.getTime() >= CROSS_PRIORITY_AGING_MS;
}

export function oldestReadyQueuedRun<T extends QueuedRunDispatchFacts>(runs: readonly T[],
  include: (run: T) => boolean = () => true): T | null {
  let oldest: T | null = null;
  for (const run of runs) {
    if (!isOldestShareEligible(run) || !include(run)) continue;
    if (!oldest || run.createdAt.getTime() < oldest.createdAt.getTime()) oldest = run;
  }
  return oldest;
}

/**
 * The run the oldest-run share serves next within the highest ready severity
 * band (`highestReadyPriorityRank`): the longest-waiting run past the aging
 * bound that a person asked for or whose task a person created (a system
 * continuation of a person's stalled task included), else the longest-waiting
 * agent-work run past it in that same severity band. Other system recovery has
 * its own share.
 */
export function oldestShareCandidate<T extends QueuedRunDispatchFacts>(runs: readonly T[], now: Date): T | null {
  const topPriority = highestReadyPriorityRank(runs);
  if (topPriority === null) return null;
  const aged = (run: T) => run.priorityRank === topPriority && hasQueuedRunAged(run, now);
  return oldestReadyQueuedRun(runs, run => aged(run) && isPersonWaitingRun(run, now))
    ?? oldestReadyQueuedRun(runs, run => aged(run) && !isSystemRecoveryRun(run));
}

/**
 * The run the cross-priority anti-starvation share serves next: among ready
 * non-recovery runs strictly below `highestReadyPriorityRank` that have waited
 * past `CROSS_PRIORITY_AGING_MS`, the longest-waiting run a person is waiting
 * on, else the longest-waiting agent-work run. System recovery has its own
 * cross-band share.
 */
export function crossPriorityAgedCandidate<T extends QueuedRunDispatchFacts>(runs: readonly T[], now: Date): T | null {
  const topPriority = highestReadyPriorityRank(runs);
  if (topPriority === null) return null;
  const eligible = (run: T) =>
    run.priorityRank > topPriority && !isSystemRecoveryRun(run) && hasQueuedRunCrossPriorityAged(run, now);
  return oldestReadyQueuedRun(runs, run => eligible(run) && isPersonWaitingRun(run, now))
    ?? oldestReadyQueuedRun(runs, eligible);
}

/**
 * One of the agent's recent starts. `personOrigin`: a person asked for it (its
 * wake or source chain). `personWaiting`: that, or its task was created by a
 * person.
 */
export type QueuedRunStart = { wakeReason: string | null; createdAt: Date; startedAt?: Date | null; personOrigin?: boolean;
  personWaiting?: boolean; cleanContinuation?: boolean };

/** A dispatched run as the start history records it. */
export function queuedRunStartOf(run: QueuedRunDispatchFacts, now: Date): QueuedRunStart {
  return { wakeReason: run.wakeReason, createdAt: run.createdAt, personOrigin: !isSystemRecoveryRun(run) && isPersonRequestedRun(run),
    personWaiting: isPersonWaitingRun(run, now), cleanContinuation: Boolean(run.cleanContinuation) };
}

/**
 * Whether a start used up the oldest-run share's turn: it was at least as old
 * as the candidate, and, while the candidate is a run people wait on, it was
 * one too. Older agent work never uses up a person's turn.
 */
function servesOldestShare(started: { createdAt: Date; personWaiting: boolean }, candidate: QueuedRunDispatchFacts, now: Date) {
  return started.createdAt.getTime() <= candidate.createdAt.getTime()
    && (started.personWaiting || !isPersonWaitingRun(candidate, now));
}

/**
 * Whether a start used up the cross-priority anti-starvation share's turn: a
 * non-recovery start that satisfies `servesOldestShare` for the candidate.
 * System recovery has its own share and must not reset or starve non-recovery
 * cross-priority turns.
 */
function servesCrossPriorityAgedShare(
  started: Pick<QueuedRunStart, "wakeReason" | "createdAt" | "personOrigin" | "personWaiting" | "cleanContinuation">,
  candidate: QueuedRunDispatchFacts,
  now: Date,
) {
  return !isSystemRecoveryRun({
    wakeReason: started.wakeReason,
    requestedByUser: Boolean(started.personOrigin),
    cleanContinuation: Boolean(started.cleanContinuation),
  }) && servesOldestShare(
    { createdAt: started.createdAt, personWaiting: Boolean(started.personWaiting) },
    candidate,
    now,
  );
}

// A simultaneous in-band oldest-work turn can delay the cross-priority turn
// once; older tasks becoming ready between passes must not keep deferring it.
// Only explicit person requests in the active priority band hold the turn so a
// starving lower-priority person request never blocks itself.
function crossPriorityAgedDue(
  sinceCrossPriorityAged: number,
  priority: number,
  activeBandPersonWaiting: boolean,
  oldestDue: boolean,
) {
  return sinceCrossPriorityAged >= (oldestDue ? CROSS_PRIORITY_DISPATCH_SHARE : CROSS_PRIORITY_DISPATCH_SHARE - 1)
    && priority !== CRITICAL_PRIORITY_RANK
    && !activeBandPersonWaiting;
}

// Measure the wait from queue admission, even when critical or person work
// temporarily holds the turn. A recently admitted wake stays in its own band.
function recoveryShareWaits(runs: readonly QueuedRunDispatchFacts[], now: Date) {
  if (runs.length < 2) return { inBand: null, aged: null };
  const top = highestReadyPriorityRank(runs);
  const inBand = oldestReadyQueuedRun(runs, run => run.priorityRank === top && isSystemRecoveryRun(run));
  const aged = oldestReadyQueuedRun(runs, run => isSystemRecoveryRun(run) && hasQueuedRunAged(run, now));
  return { inBand, aged };
}

// Newer recovery starts still spend the ordinary in-band share, but cannot
// repeatedly spend the oldest wake's turn. Both paths use this same clock.
function recoveryTurns(input: QueuedRunDispatchInput) {
  let sinceRecovery = input.startsSinceRecovery;
  let sinceAged = input.startsSinceAgedRecovery ?? sinceRecovery;
  return {
    inBandDue: () => sinceRecovery >= RECOVERY_DISPATCH_SHARE - 1,
    // A simultaneous oldest-work turn can delay recovery once. Older tasks
    // becoming ready between passes must not keep deferring an overdue turn.
    agedDue: (priority: number, personWaiting: boolean, oldestDue: boolean) =>
      sinceAged >= (oldestDue ? RECOVERY_DISPATCH_SHARE : RECOVERY_DISPATCH_SHARE - 1)
      && priority !== CRITICAL_PRIORITY_RANK && !personWaiting,
    claimed(run: QueuedRunDispatchFacts, waiting: QueuedRunDispatchFacts | undefined) {
      const recovery = countsAsRecoveryStart(run);
      sinceRecovery = recovery ? 0 : sinceRecovery + 1;
      sinceAged = recovery && (!waiting || run.createdAt <= waiting.createdAt) ? 0 : sinceAged + 1;
    },
  };
}

/** Where the start history must reach back to for `dispatchCountersFromStarts`, or null when no counter needs it. */
export function dispatchHistoryStart<T extends QueuedRunDispatchFacts>(runs: readonly T[], now: Date): Date | null {
  const { inBand, aged } = recoveryShareWaits(runs, now);
  const candidate = runs.length > 1 ? oldestShareCandidate(runs, now) : null;
  const crossCandidate = runs.length > 1 ? crossPriorityAgedCandidate(runs, now) : null;
  const at = Math.min((aged ?? inBand)?.createdAt.getTime() ?? Infinity,
    candidate?.createdAt.getTime() ?? Infinity,
    crossCandidate?.createdAt.getTime() ?? Infinity);
  return Number.isFinite(at) ? new Date(at) : null;
}

/**
 * Derives the share counters from this agent's recent starts, newest first.
 * The dispatcher is rebuilt for every pass, so its shares carry over through
 * the agent's own start history rather than process memory. A person's
 * recovery restart (`personOrigin`) is person work, so it does not use up
 * system recovery's share.
 */
export function dispatchCountersFromStarts<T extends QueuedRunDispatchFacts>(runs: readonly T[],
  recentStarts: readonly QueuedRunStart[], now: Date): Omit<QueuedRunDispatchInput, "now"> {
  const startsSince = (at: number) => recentStarts.filter(start => !start.startedAt || start.startedAt.getTime() >= at);
  const { inBand, aged } = recoveryShareWaits(runs, now);
  const recoveryCount = (waiting: QueuedRunDispatchFacts | null, requireOlder: boolean) => {
    if (!waiting) return 0;
    const starts = startsSince(waiting.createdAt.getTime()).slice(0, RECOVERY_DISPATCH_SHARE);
    const last = starts.findIndex(start => (!requireOlder || start.createdAt <= waiting.createdAt)
      && countsAsRecoveryStart({ wakeReason: start.wakeReason, requestedByUser: Boolean(start.personOrigin) }));
    return last < 0 ? starts.length : last;
  };
  const startsSinceRecovery = recoveryCount(inBand, false);
  const startsSinceAgedRecovery = recoveryCount(aged, true);
  let startsSinceOldest = 0;
  const candidate = runs.length > 1 ? oldestShareCandidate(runs, now) : null;
  if (candidate) {
    const starts = startsSince(candidate.createdAt.getTime()).slice(0, OLDEST_DISPATCH_SHARE);
    const last = starts.findIndex(start => servesOldestShare({ createdAt: start.createdAt,
      personWaiting: Boolean(start.personWaiting) }, candidate, now));
    startsSinceOldest = last < 0 ? starts.length : last;
  }
  let startsSinceCrossPriorityAged = 0;
  const crossCandidate = runs.length > 1 ? crossPriorityAgedCandidate(runs, now) : null;
  if (crossCandidate) {
    const starts = startsSince(crossCandidate.createdAt.getTime()).slice(0, CROSS_PRIORITY_DISPATCH_SHARE);
    const last = starts.findIndex(start => servesCrossPriorityAgedShare(start, crossCandidate, now));
    startsSinceCrossPriorityAged = last < 0 ? starts.length : last;
  }
  return { startsSinceRecovery, startsSinceAgedRecovery, startsSinceOldest, startsSinceCrossPriorityAged };
}

function sortForDispatch<T extends QueuedRunDispatchFacts>(runs: readonly T[], now: Date): T[] {
  const readyGroup = (run: T) => (isReady(run) ? 0 : 1);
  const unblockerGroup = (run: T) => (run.isUnblocker ? 0 : 1);
  const tier = (run: T) => {
    const runClass = queuedRunDispatchClass(run, now);
    // Old backlog that has waited past the aging bound rejoins the other recovery, never more.
    return runClass === "recovery_backlog" && hasQueuedRunAged(run, now) ? CLASS_TIER.recovery : CLASS_TIER[runClass];
  };
  const backgroundRank = (run: T) => (isBackgroundAutomationRun(run) ? 1 : 0);
  return [...runs].sort((left, right) =>
    readyGroup(left) - readyGroup(right)
    || unblockerGroup(left) - unblockerGroup(right)
    || left.priorityRank - right.priorityRank
    || tier(left) - tier(right)
    || backgroundRank(left) - backgroundRank(right)
    || left.readinessRank - right.readinessRank
    || left.createdAt.getTime() - right.createdAt.getTime());
}

export function createQueuedRunDispatcher<T extends QueuedRunDispatchFacts>(
  runs: readonly T[],
  input: QueuedRunDispatchInput,
) {
  const remaining = sortForDispatch(runs, input.now);
  const turns = recoveryTurns(input);
  let sinceOldest = input.startsSinceOldest ?? 0;
  let sinceCrossPriorityAged = input.startsSinceCrossPriorityAged ?? 0;
  return {
    next(): T | null {
      if (!remaining.length) return null;
      if (isReadyUnblocker(remaining[0]!)) return remaining.shift()!;
      const oldest = sinceOldest >= OLDEST_DISPATCH_SHARE - 1 ? oldestShareCandidate(remaining, input.now) : null;
      const topPriority = highestReadyPriorityRank(remaining);
      if (topPriority !== null && turns.agedDue(topPriority, remaining.some(holdsRecoveryShare), oldest !== null)) {
        const aged = oldestReadyQueuedRun(remaining, run => isSystemRecoveryRun(run) && hasQueuedRunAged(run, input.now));
        if (aged) return remaining.splice(remaining.indexOf(aged), 1)[0]!;
      }
      const activeBandPersonWaiting = topPriority !== null
        && remaining.some(run => run.priorityRank === topPriority && holdsRecoveryShare(run));
      if (topPriority !== null
        && crossPriorityAgedDue(sinceCrossPriorityAged, topPriority, activeBandPersonWaiting, oldest !== null)) {
        const crossAged = crossPriorityAgedCandidate(remaining, input.now);
        if (crossAged) return remaining.splice(remaining.indexOf(crossAged), 1)[0]!;
      }
      if (oldest) return remaining.splice(remaining.indexOf(oldest), 1)[0]!;
      if (topPriority !== null && turns.inBandDue() && !activeBandPersonWaiting) {
        const inBand = (run: T) => run.priorityRank === topPriority && isSystemRecoveryRun(run);
        const recovery = oldestReadyQueuedRun(remaining, run => inBand(run) && hasQueuedRunAged(run, input.now))
          ?? remaining.find(run => inBand(run) && isOldestShareEligible(run));
        if (recovery) return remaining.splice(remaining.indexOf(recovery), 1)[0]!;
      }
      return remaining.shift()!;
    },
    claimed(run: T) {
      turns.claimed(run, oldestReadyQueuedRun(remaining, isSystemRecoveryRun) ?? undefined);
      // The same rules dispatchCountersFromStarts reads from the start history.
      const before = [...remaining, run];
      const oldest = oldestShareCandidate(before, input.now);
      sinceOldest = !oldest || servesOldestShare({ createdAt: run.createdAt, personWaiting: isPersonWaitingRun(run, input.now) },
        oldest, input.now) ? 0 : sinceOldest + 1;
      const crossCandidate = crossPriorityAgedCandidate(before, input.now);
      sinceCrossPriorityAged = !crossCandidate
        || servesCrossPriorityAgedShare(queuedRunStartOf(run, input.now), crossCandidate, input.now)
        ? 0 : sinceCrossPriorityAged + 1;
    },
  };
}

export function orderQueuedRunsForDispatch<T extends QueuedRunDispatchFacts>(
  runs: readonly T[],
  input: QueuedRunDispatchInput,
): T[] {
  const dispatcher = createQueuedRunDispatcher(runs, input);
  const result: T[] = [];
  for (let run = dispatcher.next(); run; run = dispatcher.next()) {
    result.push(run);
    dispatcher.claimed(run);
  }
  return result;
}

/**
 * The whole dispatch order in O(n log n), for showing each queued run's place
 * in line. It replays exactly what {@link createQueuedRunDispatcher} does when
 * every offered run is claimed ({@link orderQueuedRunsForDispatch}), without
 * that replay's rescans of the remaining queue after each step. Dispatch itself
 * stops after the free slots, so it keeps the simpler dispatcher.
 */
export function queuedRunDispatchLine<T extends QueuedRunDispatchFacts>(
  runs: readonly T[],
  input: QueuedRunDispatchInput,
): T[] {
  const now = input.now;
  const order = sortForDispatch(runs, now);
  const removed = new Uint8Array(order.length);
  // Oldest first; ties keep dispatch order, as oldestReadyQueuedRun keeps the first of equal ages.
  const byAge = (list: number[]) =>
    list.sort((left, right) => order[left]!.createdAt.getTime() - order[right]!.createdAt.getTime() || left - right);
  // A list's first entry not yet started; lists stay in their order, so each pointer only moves forward.
  const cursor = (list: number[]) => {
    let pointer = 0;
    return () => {
      while (pointer < list.length && removed[list[pointer]!]) pointer += 1;
      return pointer < list.length ? list[pointer]! : -1;
    };
  };
  // `head()` walks `order` in non-decreasing `priorityRank`, so an entry with
  // priority <= `topPriority` can never be strictly below a future band.
  const cursorBelowPriority = (list: number[]) => {
    let pointer = 0;
    return (topPriority: number) => {
      while (pointer < list.length && (removed[list[pointer]!] || order[list[pointer]!]!.priorityRank <= topPriority)) {
        pointer += 1;
      }
      return pointer < list.length ? list[pointer]! : -1;
    };
  };
  const agedFirst = (next: () => number) => () => {
    const index = next();
    return index >= 0 && hasQueuedRunAged(order[index]!, now) ? index : -1;
  };
  type PriorityCursors = {
    oldestPersonWaiting: () => number;
    oldestWork: () => number;
    oldestRecovery: () => number;
    firstRecovery: () => number;
    readyPeople: number;
    remainingCount: number;
  };
  const allRecovery: number[] = [];
  const allCrossPriorityPersonWaiting: number[] = [];
  const allCrossPriorityWork: number[] = [];
  let readyPeople = 0;
  const buckets = new Map<number, {
    personWaiting: number[];
    work: number[];
    recovery: number[];
    readyPeople: number;
    remainingCount: number;
  }>();
  for (let index = 0; index < order.length; index += 1) {
    const run = order[index]!;
    if (!isReady(run)) continue;
    let bucket = buckets.get(run.priorityRank);
    if (!bucket) {
      bucket = { personWaiting: [], work: [], recovery: [], readyPeople: 0, remainingCount: 0 };
      buckets.set(run.priorityRank, bucket);
    }
    bucket.remainingCount += 1;
    const eligible = isOldestShareEligible(run);
    const recovery = isSystemRecoveryRun(run);
    if (eligible && isPersonWaitingRun(run, now)) bucket.personWaiting.push(index);
    if (eligible && !recovery) bucket.work.push(index);
    if (eligible && !recovery && hasQueuedRunCrossPriorityAged(run, now)) {
      if (isPersonWaitingRun(run, now)) allCrossPriorityPersonWaiting.push(index);
      allCrossPriorityWork.push(index);
    }
    if (eligible && recovery) {
      bucket.recovery.push(index);
      allRecovery.push(index);
    }
    if (holdsRecoveryShare(run)) {
      bucket.readyPeople += 1;
      readyPeople += 1;
    }
  }
  const cursorsByPriority = new Map<number, PriorityCursors>();
  for (const [priorityRank, bucket] of buckets) {
    cursorsByPriority.set(priorityRank, {
      oldestPersonWaiting: agedFirst(cursor(byAge(bucket.personWaiting))),
      oldestWork: agedFirst(cursor(byAge(bucket.work))),
      oldestRecovery: agedFirst(cursor(byAge([...bucket.recovery]))),
      firstRecovery: cursor(bucket.recovery),
      readyPeople: bucket.readyPeople,
      remainingCount: bucket.remainingCount,
    });
  }
  const sortedPriorities = [...buckets.keys()].sort((left, right) => left - right);
  let priorityPointer = 0;
  const topReadyPriority = () => {
    while (
      priorityPointer < sortedPriorities.length &&
      (cursorsByPriority.get(sortedPriorities[priorityPointer]!)?.remainingCount ?? 0) === 0
    ) {
      priorityPointer += 1;
    }
    return priorityPointer < sortedPriorities.length ? sortedPriorities[priorityPointer]! : undefined;
  };
  const oldestRecovery = agedFirst(cursor(byAge(allRecovery)));
  const oldestCrossPriorityPersonWaiting = cursorBelowPriority(byAge(allCrossPriorityPersonWaiting));
  const oldestCrossPriorityWork = cursorBelowPriority(byAge(allCrossPriorityWork));
  const head = cursor(order.map((_, index) => index));
  const turns = recoveryTurns(input);
  let sinceOldest = input.startsSinceOldest ?? 0;
  let sinceCrossPriorityAged = input.startsSinceCrossPriorityAged ?? 0;
  const result: T[] = [];
  while (result.length < order.length) {
    const first = head();
    const firstRun = order[first]!;
    const topPriority = topReadyPriority();
    const band = topPriority !== undefined ? cursorsByPriority.get(topPriority) : undefined;
    const candidate = band
      ? (() => { const person = band.oldestPersonWaiting(); return person >= 0 ? person : band.oldestWork(); })()
      : -1;
    const crossCandidate = band && topPriority !== undefined
      ? (() => {
        const person = oldestCrossPriorityPersonWaiting(topPriority);
        return person >= 0 ? person : oldestCrossPriorityWork(topPriority);
      })()
      : -1;
    let pick = -1;
    if (isReadyUnblocker(firstRun)) {
      pick = first;
    } else {
      const oldestPick = sinceOldest >= OLDEST_DISPATCH_SHARE - 1 ? candidate : -1;
      if (band && topPriority !== undefined && turns.agedDue(topPriority, readyPeople > 0, oldestPick >= 0)) {
        pick = oldestRecovery();
      }
      if (pick < 0 && band && topPriority !== undefined
        && crossPriorityAgedDue(sinceCrossPriorityAged, topPriority, band.readyPeople > 0, oldestPick >= 0)) {
        pick = crossCandidate;
      }
      if (pick < 0) pick = oldestPick;
      if (pick < 0 && band && band.readyPeople === 0 && turns.inBandDue()) {
        pick = band.oldestRecovery();
        if (pick < 0) pick = band.firstRecovery();
      }
      if (pick < 0) pick = first;
    }
    removed[pick] = 1;
    const run = order[pick]!;
    if (isReady(run)) {
      const runBand = cursorsByPriority.get(run.priorityRank);
      if (runBand) runBand.remainingCount -= 1;
    }
    if (holdsRecoveryShare(run)) {
      readyPeople -= 1;
      const runBand = cursorsByPriority.get(run.priorityRank);
      if (runBand) runBand.readyPeople -= 1;
    }
    result.push(run);
    turns.claimed(run, order[oldestRecovery()]);
    sinceOldest = candidate < 0 || servesOldestShare({ createdAt: run.createdAt, personWaiting: isPersonWaitingRun(run, now) },
      order[candidate]!, now) ? 0 : sinceOldest + 1;
    sinceCrossPriorityAged = crossCandidate < 0
      || servesCrossPriorityAgedShare(queuedRunStartOf(run, now), order[crossCandidate]!, now)
      ? 0 : sinceCrossPriorityAged + 1;
  }
  return result;
}

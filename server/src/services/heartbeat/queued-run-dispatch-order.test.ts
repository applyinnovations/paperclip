import { describe, expect, it } from "vitest";
import {
  CROSS_PRIORITY_AGING_MS,
  CROSS_PRIORITY_DISPATCH_SHARE,
  OLDEST_DISPATCH_SHARE,
  QUEUED_RUN_AGING_MS,
  RECOVERY_BACKLOG_AGE_MS,
  createQueuedRunDispatcher,
  crossPriorityAgedCandidate,
  dispatchCountersFromStarts,
  dispatchHistoryStart,
  hasQueuedRunCrossPriorityAged,
  queuedRunStartOf,
  RECOVERY_DISPATCH_SHARE,
  isRecoveryWakeReason,
  orderQueuedRunsForDispatch,
  queuedRunDispatchLine,
  queuedRunDispatchClass,
  type QueuedRunDispatchFacts,
} from "./queued-run-dispatch-order.js";

const now = new Date("2026-11-12T23:30:00.000Z");
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

let sequence = 0;
function run(input: Partial<QueuedRunDispatchFacts> & { wakeReason: string }): QueuedRunDispatchFacts {
  sequence += 1;
  return { id: `run-${sequence}`, createdAt: minutesAgo(40), requestedByUser: false, sourceEndedAt: null,
    readinessRank: 0, priorityRank: 2, ...input };
}
const backlogRecovery = (createdMinutesAgo = 40) => run({ wakeReason: "issue_recovery_action_restored",
  createdAt: minutesAgo(createdMinutesAgo), sourceEndedAt: minutesAgo(180) });
const personRetry = (createdMinutesAgo = 1) => run({ wakeReason: "task_retry", requestedByUser: true,
  createdAt: minutesAgo(createdMinutesAgo) });

function dispatch(queue: QueuedRunDispatchFacts[], options: { steps: number; arrivals?: (step: number) => QueuedRunDispatchFacts[] }) {
  const started: QueuedRunDispatchFacts[] = [];
  let pending = [...queue];
  for (let step = 0; step < options.steps && (pending.length || options.arrivals); step += 1) {
    pending.push(...(options.arrivals?.(step) ?? []));
    if (!pending.length) break;
    const lastRecovery = [...started].reverse().findIndex(entry => isRecoveryWakeReason(entry.wakeReason));
    const startsSinceRecovery = lastRecovery < 0 ? Math.min(started.length, RECOVERY_DISPATCH_SHARE) : lastRecovery;
    const [next] = orderQueuedRunsForDispatch(pending, { now, startsSinceRecovery });
    started.push(next!);
    pending = pending.filter(entry => entry.id !== next!.id);
  }
  return { started, pending };
}

describe("queued run dispatch order", () => {
  it("starts a person's Retry ahead of a burst of recovery wakes, and every recovery wake still runs", () => {
    const burst = Array.from({ length: 40 }, (_, index) => backlogRecovery(60 - index));
    const retry = personRetry();
    const { started, pending } = dispatch([...burst, retry], { steps: 100 });
    expect(started[0]!.id).toBe(retry.id);
    expect(pending).toHaveLength(0);
    expect(started.filter(entry => entry.wakeReason === "issue_recovery_action_restored")).toHaveLength(40);
  });

  it("puts chat messages and assignments by a person ahead of recovery wakes", () => {
    const burst = Array.from({ length: 5 }, () => backlogRecovery());
    const chat = run({ wakeReason: "External chat message received", createdAt: minutesAgo(2) });
    const assignment = run({ wakeReason: "issue_assigned", requestedByUser: true, createdAt: minutesAgo(1) });
    const ordered = orderQueuedRunsForDispatch([...burst, chat, assignment], { now, startsSinceRecovery: 0 });
    expect(ordered.slice(0, 2).map(entry => entry.id).sort()).toEqual([chat.id, assignment.id].sort());
  });

  it("holds recovery wakes while people keep sending work", () => {
    const burst = Array.from({ length: 10 }, () => backlogRecovery());
    const { started, pending } = dispatch(burst, { steps: 40, arrivals: () => [personRetry()] });
    expect(started.every(entry => entry.wakeReason === "task_retry")).toBe(true);
    expect(pending.filter(entry => entry.wakeReason === "issue_recovery_action_restored")).toHaveLength(burst.length);
  });

  it("keeps draining recovery wakes at their share while agents keep sending work", () => {
    const burst = Array.from({ length: 10 }, () => backlogRecovery());
    const steps = burst.length * RECOVERY_DISPATCH_SHARE;
    const { started } = dispatch(burst, { steps, arrivals: () => [run({ wakeReason: "issue_assigned", createdAt: minutesAgo(1) })] });
    const recoveryStarts = started.filter(entry => entry.wakeReason === "issue_recovery_action_restored").length;
    expect(recoveryStarts).toBe(burst.length);
    for (let window = 0; window + RECOVERY_DISPATCH_SHARE <= started.length; window += 1) {
      const slice = started.slice(window, window + RECOVERY_DISPATCH_SHARE);
      if (window + RECOVERY_DISPATCH_SHARE <= steps)
        expect(slice.some(entry => entry.wakeReason === "issue_recovery_action_restored")).toBe(true);
    }
    expect(started.filter(entry => entry.wakeReason === "issue_assigned").length).toBe(steps - burst.length);
  });

  it("keeps recovery's share of agent work when one dispatch fills many slots, and none of a person's", () => {
    const work = Array.from({ length: 12 }, () => run({ wakeReason: "issue_assigned", createdAt: minutesAgo(1) }));
    const recovery = Array.from({ length: 6 }, () => backlogRecovery());
    const batch = orderQueuedRunsForDispatch([...recovery, ...work], { now, startsSinceRecovery: 0 }).slice(0, 8);
    expect(batch.map(entry => entry.wakeReason === "issue_assigned" ? "A" : "R").join("")).toBe("AAARAAAR");
    const people = Array.from({ length: 4 }, () => personRetry());
    const mixed = orderQueuedRunsForDispatch([...recovery, ...people, ...work], { now, startsSinceRecovery: 0 }).slice(0, 8);
    expect(mixed.map(entry => entry.wakeReason === "task_retry" ? "P" : entry.wakeReason === "issue_assigned" ? "A" : "R").join(""))
      .toBe("PPPPRAAA");
  });

  it("offers the next recovery run when the reserved recovery run cannot be claimed", () => {
    const people = Array.from({ length: 4 }, () => run({ wakeReason: "issue_assigned", createdAt: minutesAgo(1) }));
    const stuck = backlogRecovery(59);
    const claimable = backlogRecovery(30);
    const dispatcher = createQueuedRunDispatcher([...people, stuck, claimable], { now, startsSinceRecovery: RECOVERY_DISPATCH_SHARE - 1 });
    const first = dispatcher.next();
    expect(first!.id).toBe(stuck.id);
    const second = dispatcher.next();
    expect(second!.id).toBe(claimable.id);
    dispatcher.claimed(second!);
    expect(dispatcher.next()!.wakeReason).toBe("issue_assigned");
  });

  it("does not put a fresh interruption's continuation behind old-backlog recovery wakes", () => {
    const backlog = Array.from({ length: 12 }, (_, index) => backlogRecovery(50 - index));
    const fresh = run({ wakeReason: "issue_recovery_action_restored", createdAt: minutesAgo(1), sourceEndedAt: minutesAgo(3) });
    expect(queuedRunDispatchClass(fresh, now)).toBe("recovery");
    expect(queuedRunDispatchClass(backlog[0]!, now)).toBe("recovery_backlog");
    const ordered = orderQueuedRunsForDispatch([...backlog, fresh], { now, startsSinceRecovery: 0 });
    expect(ordered[0]!.id).toBe(fresh.id);
  });

  it("treats a recovery wake without a known source as backlog once it has waited past the backlog age", () => {
    const waited = run({ wakeReason: "issue_continuation_needed", createdAt: new Date(now.getTime() - RECOVERY_BACKLOG_AGE_MS - 1) });
    const recent = run({ wakeReason: "issue_continuation_needed", createdAt: minutesAgo(5) });
    expect(queuedRunDispatchClass(waited, now)).toBe("recovery_backlog");
    expect(queuedRunDispatchClass(recent, now)).toBe("recovery");
  });

  it("keeps runs whose dependencies are not ready last, even a person's", () => {
    const blockedRetry = run({ wakeReason: "task_retry", requestedByUser: true, readinessRank: 3, createdAt: minutesAgo(1) });
    const recovery = backlogRecovery();
    const ordered = orderQueuedRunsForDispatch([blockedRetry, recovery], { now, startsSinceRecovery: 0 });
    expect(ordered.map(entry => entry.id)).toEqual([recovery.id, blockedRetry.id]);
  });

  it("orders by priority first, then readiness and age within a class", () => {
    const later = run({ wakeReason: "issue_assigned", createdAt: minutesAgo(1) });
    const earlier = run({ wakeReason: "issue_assigned", createdAt: minutesAgo(5) });
    const urgent = run({ wakeReason: "issue_assigned", priorityRank: 0, createdAt: minutesAgo(1) });
    const inProgress = run({ wakeReason: "issue_assigned", readinessRank: 0, priorityRank: 3, createdAt: minutesAgo(1) });
    const todo = run({ wakeReason: "issue_assigned", readinessRank: 1, priorityRank: 0, createdAt: minutesAgo(9) });
    const ordered = orderQueuedRunsForDispatch([todo, later, earlier, urgent, inProgress], { now, startsSinceRecovery: 0 });
    expect(ordered.map(entry => entry.id)).toEqual([urgent.id, todo.id, earlier.id, later.id, inProgress.id]);
  });

  it("starts an old queued continuation within a bounded number of starts while fresh agent and recovery work keeps arriving", () => {
    const continuation = run({ wakeReason: "issue_continuation_needed", createdAt: minutesAgo(150), sourceEndedAt: minutesAgo(152) });
    const started: QueuedRunDispatchFacts[] = [];
    let pending: QueuedRunDispatchFacts[] = [continuation];
    const steps = 40;
    for (let step = 0; step < steps; step += 1) {
      pending.push(run({ wakeReason: "issue_assigned", createdAt: minutesAgo(1) }),
        run({ wakeReason: "issue_continuation_needed", createdAt: minutesAgo(1), sourceEndedAt: minutesAgo(2) }));
      const [next] = orderQueuedRunsForDispatch(pending, { now, ...dispatchCountersFromStarts(pending, [...started].reverse().map(run => queuedRunStartOf(run, now)), now) });
      started.push(next!);
      pending = pending.filter(entry => entry.id !== next!.id);
    }
    const position = started.findIndex(entry => entry.id === continuation.id);
    expect(position).toBeGreaterThanOrEqual(0);
    expect(position).toBeLessThan(RECOVERY_DISPATCH_SHARE);
    expect(started.slice(0, position).every(entry => entry.wakeReason === "issue_assigned")).toBe(true);
  });

  it("serves the longest-waiting run within the highest ready priority once every share even when fresher work outranks it", () => {
    const people = Array.from({ length: 8 }, () => personRetry());
    const old = run({ wakeReason: "issue_monitor_due", priorityRank: 2, createdAt: minutesAgo(200) });
    const ordered = orderQueuedRunsForDispatch([...people, old], { now, startsSinceRecovery: 0, startsSinceOldest: 0 });
    expect(ordered.findIndex(entry => entry.id === old.id)).toBe(OLDEST_DISPATCH_SHARE - 1);
    const due = orderQueuedRunsForDispatch([...people, old], { now, startsSinceRecovery: 0, startsSinceOldest: OLDEST_DISPATCH_SHARE - 1 });
    expect(due[0]!.id).toBe(old.id);
  });

  it("does not use the oldest-run share for a run that has not waited past the aging bound", () => {
    const people = Array.from({ length: 3 }, () => personRetry());
    const recent = run({ wakeReason: "issue_assigned", createdAt: new Date(now.getTime() - QUEUED_RUN_AGING_MS + 60_000) });
    const ordered = orderQueuedRunsForDispatch([...people, recent], { now, startsSinceRecovery: 0, startsSinceOldest: OLDEST_DISPATCH_SHARE - 1 });
    expect(ordered[0]!.wakeReason).toBe("task_retry");
  });

  it("never lets a long-waiting recovery run age ahead of agent work or into the oldest-run share", () => {
    const aged = run({ wakeReason: "issue_continuation_needed", createdAt: minutesAgo(400), sourceEndedAt: minutesAgo(402) });
    const fresh = run({ wakeReason: "issue_assigned", createdAt: minutesAgo(1) });
    const ordered = orderQueuedRunsForDispatch([fresh, aged], { now, startsSinceRecovery: 0, startsSinceOldest: OLDEST_DISPATCH_SHARE - 1 });
    expect(ordered.map(entry => entry.id)).toEqual([fresh.id, aged.id]);
  });

  it("passes the oldest-run share to the next oldest run in the active priority band while the oldest one keeps failing to claim", () => {
    const people = Array.from({ length: 3 }, () => personRetry());
    const stuck = run({ wakeReason: "issue_continuation_needed", createdAt: minutesAgo(300), shareDeferred: true });
    const next = run({ wakeReason: "issue_monitor_due", priorityRank: 2, createdAt: minutesAgo(200) });
    const ordered = orderQueuedRunsForDispatch([...people, stuck, next], { now, startsSinceRecovery: 0,
      startsSinceOldest: OLDEST_DISPATCH_SHARE - 1 });
    expect(ordered[0]!.id).toBe(next.id);
    expect(ordered.slice(1, 3).every(entry => entry.wakeReason === "task_retry")).toBe(true);
  });

  it("starts the oldest continuations of a long backlog within a bound while later assignments and fresh recovery keep arriving", () => {
    const continuations = [278, 245, 243].map(age => run({ wakeReason: "issue_continuation_needed", createdAt: minutesAgo(age),
      sourceEndedAt: minutesAgo(age + 2) }));
    const assignments = Array.from({ length: 80 }, (_, index) => run({ wakeReason: "issue_assigned", readinessRank: 1,
      createdAt: minutesAgo(230 - index * 2) }));
    const started: QueuedRunDispatchFacts[] = [];
    let pending: QueuedRunDispatchFacts[] = [...continuations, ...assignments];
    for (let step = 0; step < 3 * OLDEST_DISPATCH_SHARE; step += 1) {
      pending.push(run({ wakeReason: "issue_recovery_action_restored", createdAt: minutesAgo(1), sourceEndedAt: minutesAgo(2) }),
        run({ wakeReason: "issue_assigned", readinessRank: 1, createdAt: minutesAgo(1) }));
      const [next] = orderQueuedRunsForDispatch(pending, { now, ...dispatchCountersFromStarts(pending, [...started].reverse().map(run => queuedRunStartOf(run, now)), now) });
      started.push(next!);
      pending = pending.filter(entry => entry.id !== next!.id);
    }
    for (const continuation of continuations) expect(started.map(entry => entry.id)).toContain(continuation.id);
  });
});

describe("work on a task tree a person created", () => {
  const newAssignment = (createdMinutesAgo: number) => run({ wakeReason: "issue_assigned", requestedByUser: true,
    readinessRank: 1, createdAt: minutesAgo(createdMinutesAgo) });
  const first = (queue: QueuedRunDispatchFacts[]) => {
    const input = { now, startsSinceRecovery: 0, startsSinceOldest: 0 };
    const [next] = orderQueuedRunsForDispatch(queue, input);
    expect(queuedRunDispatchLine(queue, input)[0]!.id).toBe(next!.id);
    return next!;
  };

  it("starts the parent's resume after its children complete ahead of a newer assignment by a person", () => {
    const resume = run({ wakeReason: "issue_children_completed", personTask: true, readinessRank: 1, createdAt: minutesAgo(20) });
    const assignment = newAssignment(10);
    expect(queuedRunDispatchClass(resume, now)).toBe("person");
    expect(first([assignment, resume]).id).toBe(resume.id);
  });

  it("starts a subtask of a person's task ahead of a newer assignment by a person", () => {
    const subtask = run({ wakeReason: "issue_assigned", personTask: true, readinessRank: 1, createdAt: minutesAgo(20) });
    const assignment = newAssignment(10);
    expect(first([assignment, subtask]).id).toBe(subtask.id);
  });

  it("keeps work on a tree an agent started in the work tier, behind a newer assignment by a person", () => {
    const agentTree = run({ wakeReason: "issue_children_completed", readinessRank: 1, createdAt: minutesAgo(20) });
    const assignment = newAssignment(10);
    expect(queuedRunDispatchClass(agentTree, now)).toBe("work");
    expect(first([agentTree, assignment]).id).toBe(assignment.id);
  });

  it("keeps system recovery on a person's tree in the recovery tier", () => {
    const recovery = run({ wakeReason: "issue_continuation_needed", personTask: true, sourceEndedAt: minutesAgo(5),
      createdAt: minutesAgo(4) });
    expect(queuedRunDispatchClass(recovery, now)).toBe("recovery");
  });

  it("starts a person's task continuing after the tool-call loop limit with that person's work, not after the aging bound", () => {
    const continuation = run({ wakeReason: "issue_continuation_needed", cleanContinuation: true, personTask: true,
      readinessRank: 0, createdAt: minutesAgo(5) });
    expect(queuedRunDispatchClass(continuation, now)).toBe("person");
    const started: QueuedRunDispatchFacts[] = [];
    let pending: QueuedRunDispatchFacts[] = [continuation, newAssignment(8), newAssignment(6)];
    for (let step = 0; step < 2 * OLDEST_DISPATCH_SHARE && !started.includes(continuation); step += 1) {
      pending.push(newAssignment(0), run({ wakeReason: "issue_assigned", createdAt: minutesAgo(0) }));
      const history = [...started].reverse().map(entry => queuedRunStartOf(entry, now));
      const [next] = orderQueuedRunsForDispatch(pending, { now, ...dispatchCountersFromStarts(pending, history, now) });
      started.push(next!);
      pending = pending.filter(entry => entry.id !== next!.id);
    }
    expect(started[0]!.id).toBe(continuation.id);
  });

  it("keeps a failure retry of a person's task in the recovery tier while people wait", () => {
    const failureRetry = run({ wakeReason: "issue_continuation_needed", personTask: true, readinessRank: 0,
      sourceEndedAt: minutesAgo(6), createdAt: minutesAgo(5) });
    expect(queuedRunDispatchClass(failureRetry, now)).toBe("recovery");
    const people = [newAssignment(4), newAssignment(3)];
    const ordered = orderQueuedRunsForDispatch([failureRetry, ...people], { now, startsSinceRecovery: RECOVERY_DISPATCH_SHARE - 1 });
    expect(ordered.map(entry => entry.id)).toEqual([...people.map(entry => entry.id), failureRetry.id]);
  });

  it("counts a clean continuation's start against system recovery's share, as the start history does", () => {
    const continuation = run({ wakeReason: "issue_continuation_needed", cleanContinuation: true, createdAt: minutesAgo(3) });
    const recovery = run({ wakeReason: "issue_recovery_action_restored", createdAt: minutesAgo(2), sourceEndedAt: minutesAgo(3) });
    const work = Array.from({ length: 4 }, () => run({ wakeReason: "issue_assigned", createdAt: minutesAgo(1) }));
    const queue = [continuation, recovery, ...work];
    const input = { now, startsSinceRecovery: RECOVERY_DISPATCH_SHARE - 2 };
    const ordered = orderQueuedRunsForDispatch(queue, input);
    expect(ordered.map(entry => entry.id)).toEqual(queuedRunDispatchLine(queue, input).map(entry => entry.id));
    expect(ordered[0]!.id).toBe(continuation.id);
    expect(ordered.findIndex(entry => entry.id === recovery.id)).toBe(RECOVERY_DISPATCH_SHARE);
    const history = [queuedRunStartOf(continuation, now)];
    expect(dispatchCountersFromStarts([recovery, ...work], history, now).startsSinceRecovery).toBe(0);
  });

  it("starts another person's new task within the oldest-run share while a deep tree keeps adding same-priority in-progress work", () => {
    const start = new Date(now.getTime() - 2 * 60 * 60_000);
    const at = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
    let id = 0;
    const treeRun = (minutes: number) => ({ id: `tree-${++id}`, wakeReason: "issue_commented", requestedByUser: false,
      personTask: true, sourceEndedAt: null, readinessRank: 0, priorityRank: 2, createdAt: at(minutes) });
    const otherPerson = { ...newAssignment(0), createdAt: at(0) };
    let pending: QueuedRunDispatchFacts[] = [otherPerson, ...Array.from({ length: 10 }, () => treeRun(0))];
    const started: QueuedRunDispatchFacts[] = [];
    // One start a minute, and the tree adds two higher-ranked (in-progress) runs of the same priority for every one that starts.
    for (let minute = 0; minute < 120 && !started.includes(otherPerson); minute += 1) {
      pending.push(treeRun(minute), treeRun(minute));
      const clock = at(minute);
      const history = [...started].reverse().map(entry => queuedRunStartOf(entry, clock));
      const [next] = orderQueuedRunsForDispatch(pending, { now: clock, ...dispatchCountersFromStarts(pending, history, clock) });
      started.push(next!);
      pending = pending.filter(entry => entry.id !== next!.id);
    }
    const position = started.indexOf(otherPerson);
    expect(position).toBeGreaterThanOrEqual(0);
    expect(position).toBeLessThan(QUEUED_RUN_AGING_MS / 60_000 + OLDEST_DISPATCH_SHARE);
  });

  it("never lets newer tree work pass another person's waiting task of the same rank", () => {
    const otherPerson = newAssignment(5);
    const tree = Array.from({ length: 20 }, (_, index) => run({ wakeReason: "issue_assigned", personTask: true, readinessRank: 1,
      createdAt: minutesAgo(4 - index * 0.1) }));
    expect(first([...tree, otherPerson]).id).toBe(otherPerson.id);
  });

  it("does not hold recovery's share for tree work a person did not ask for", () => {
    const recovery = run({ wakeReason: "issue_recovery_action_restored", createdAt: minutesAgo(3), sourceEndedAt: minutesAgo(4) });
    const tree = Array.from({ length: 5 }, () => run({ wakeReason: "issue_assigned", personTask: true, createdAt: minutesAgo(2) }));
    const ordered = orderQueuedRunsForDispatch([...tree, recovery], { now, startsSinceRecovery: RECOVERY_DISPATCH_SHARE - 1 });
    expect(ordered[0]!.id).toBe(recovery.id);
  });
});

describe("deep per-agent queue: a recovery burst behind 20 busy slots (paperclip.staging, 2026-11-13)", () => {
  // Codie, maxConcurrentRuns 20, every slot busy: each freed slot is one dispatch.
  const at = new Date("2026-11-13T14:30:00.000Z");
  const clock = (iso: string) => new Date(`2026-11-13T${iso}:00.000Z`);
  const addMinutes = (date: Date, minutes: number) => new Date(date.getTime() + minutes * 60_000);
  let id = 0;
  const make = (input: Partial<QueuedRunDispatchFacts> & { wakeReason: string; createdAt: Date }): QueuedRunDispatchFacts =>
    ({ id: `codie-${++id}`, requestedByUser: false, sourceEndedAt: null, readinessRank: 1, priorityRank: 2, ...input });
  const isPerson = (run: QueuedRunDispatchFacts) => run.requestedByUser;

  function todaysQueue() {
    // Agent-made assignments queued before the people's tasks.
    const assignments = Array.from({ length: 60 }, (_, index) => make({ wakeReason: "issue_assigned",
      createdAt: addMinutes(clock("05:00"), index * 2) }));
    // Two tasks people created, stalled by a restart at 07:25 and waiting since 07:29 on system wakes:
    // a monitor check and the assigned-work sweep's continuation. Neither wake was a person's.
    const waitingPeople = [
      make({ wakeReason: "issue_monitor_due", personTask: true, readinessRank: 0, createdAt: clock("07:29") }),
      make({ wakeReason: "issue_continuation_needed", personTask: true, readinessRank: 0, sourceEndedAt: clock("07:27"),
        createdAt: addMinutes(clock("07:29"), 1) }),
    ];
    // Later person-requested work on tasks already in progress, at higher priority.
    const laterPeople = Array.from({ length: 30 }, (_, index) => make({ wakeReason: "issue_commented", requestedByUser: true,
      readinessRank: 0, priorityRank: 1, createdAt: addMinutes(clock("08:00"), index * 12) }));
    // The burst: 139 system recovery wakes between 10:46 and 11:47 for in-progress tasks.
    const burst = Array.from({ length: 139 }, (_, index) => make({ wakeReason: "issue_recovery_action_restored",
      readinessRank: 0, sourceEndedAt: clock("09:00"), createdAt: addMinutes(clock("10:46"), Math.floor(index * 61 / 139)) }));
    return { assignments, waitingPeople, laterPeople, burst };
  }

  function dispatchOneAtATime(queue: QueuedRunDispatchFacts[], steps: number) {
    const started: Array<{ run: QueuedRunDispatchFacts; personWaiting: boolean }> = [];
    let pending = [...queue];
    for (let step = 0; step < steps; step += 1) {
      // People and agents keep adding work while the queue drains.
      if (step % 2 === 0) pending.push(make({ wakeReason: "issue_commented", requestedByUser: true, readinessRank: 0,
        priorityRank: 1, createdAt: at }));
      pending.push(make({ wakeReason: "issue_assigned", createdAt: at }));
      const history = started.map(entry => entry.run);
      const [next] = orderQueuedRunsForDispatch(pending, { now: at, ...dispatchCountersFromStarts(pending, [...history].reverse().map(run => queuedRunStartOf(run, at)), at) });
      started.push({ run: next!, personWaiting: pending.some(entry => entry !== next && isPerson(entry) && entry.readinessRank < 3) });
      pending = pending.filter(entry => entry.id !== next!.id);
    }
    return started;
  }

  it("starts the oldest run on a task a person is waiting on within the oldest-run share at the same severity, and never starts recovery while a person waits", () => {
    const { assignments, waitingPeople, laterPeople, burst } = todaysQueue();
    const highWaitingPeople = waitingPeople.map(entry => ({ ...entry, priorityRank: 1 }));
    const started = dispatchOneAtATime([...burst, ...assignments, ...laterPeople, ...highWaitingPeople], 40);
    const position = started.findIndex(entry => entry.run.id === highWaitingPeople[0]!.id);
    expect(position).toBeGreaterThanOrEqual(0);
    expect(position).toBeLessThan(OLDEST_DISPATCH_SHARE);
    // The next one starts within the following share.
    const second = started.findIndex(entry => entry.run.id === highWaitingPeople[1]!.id);
    expect(second).toBeGreaterThanOrEqual(0);
    expect(second).toBeLessThan(2 * OLDEST_DISPATCH_SHARE);
    const recoveryAheadOfPeople = started.filter(entry => entry.run.wakeReason === "issue_recovery_action_restored" && entry.personWaiting);
    expect(recoveryAheadOfPeople).toHaveLength(0);
  });

  it("does not let older agent work use up the turn of a same-priority run on a task a person created", () => {
    // Same severity: older agent assignments run in normal order unless person-task share triggers.
    const assignments = Array.from({ length: 60 }, (_, index) => make({ wakeReason: "issue_assigned", priorityRank: 2,
      createdAt: addMinutes(clock("05:00"), index * 2) }));
    const monitor = make({ wakeReason: "issue_monitor_due", personTask: true, priorityRank: 2, createdAt: clock("07:29") });
    const started: QueuedRunDispatchFacts[] = [];
    let pending = [...assignments, monitor];
    for (let step = 0; step < 2 * OLDEST_DISPATCH_SHARE && pending.length; step += 1) {
      const [next] = orderQueuedRunsForDispatch(pending, { now: at,
        ...dispatchCountersFromStarts(pending, [...started].reverse().map(run => queuedRunStartOf(run, at)), at) });
      started.push(next!);
      pending = pending.filter(entry => entry.id !== next!.id);
    }
    const position = started.findIndex(entry => entry.id === monitor.id);
    expect(position).toBeGreaterThanOrEqual(0);
    expect(position).toBeLessThan(OLDEST_DISPATCH_SHARE);
    // The place-in-line order agrees.
    const line = queuedRunDispatchLine([...assignments, monitor], { now: at, startsSinceRecovery: 0, startsSinceOldest: 0 });
    expect(line.findIndex(entry => entry.id === monitor.id)).toBeLessThan(OLDEST_DISPATCH_SHARE);
  });

  it("keeps recovery behind agent assignments once people are served, and still drains it at its share", () => {
    const { assignments, burst } = todaysQueue();
    const started: QueuedRunDispatchFacts[] = [];
    let pending = [...burst.slice(0, 3), ...assignments];
    for (let step = 0; step < 4 * RECOVERY_DISPATCH_SHARE && pending.length; step += 1) {
      const [next] = orderQueuedRunsForDispatch(pending, { now: at, ...dispatchCountersFromStarts(pending, [...started].reverse().map(run => queuedRunStartOf(run, at)), at) });
      started.push(next!);
      pending = pending.filter(entry => entry.id !== next!.id);
    }
    expect(started.filter(entry => entry.wakeReason === "issue_recovery_action_restored")).toHaveLength(3);
    expect(started[0]!.wakeReason).toBe("issue_assigned");
  });

  it("within a priority band, prioritizes interactive human chat wakes ahead of background issue_monitor_due, timer, and routine wakes even on person tasks without starving them", () => {
    const monitorOnPersonTask = make({
      wakeReason: "issue_monitor_due",
      requestedByUser: false,
      personTask: true,
      readinessRank: 0,
      priorityRank: 2,
      createdAt: clock("07:10"),
    });
    const timerOnPersonTask = make({
      wakeReason: "heartbeat_timer",
      requestedByUser: false,
      personTask: true,
      readinessRank: 0,
      priorityRank: 2,
      createdAt: clock("07:15"),
    });
    const routineBackground = make({
      wakeReason: "routine_triggered",
      requestedByUser: false,
      personTask: false,
      readinessRank: 0,
      priorityRank: 2,
      createdAt: clock("07:20"),
    });
    const chatComment = make({
      wakeReason: "issue_commented",
      requestedByUser: true,
      personTask: true,
      readinessRank: 1,
      priorityRank: 2,
      createdAt: clock("08:50"),
    });
    const chatReopen = make({
      wakeReason: "issue_reopened_via_comment",
      requestedByUser: true,
      personTask: true,
      readinessRank: 1,
      priorityRank: 2,
      createdAt: clock("08:51"),
    });
    const userAssigned = make({
      wakeReason: "issue_assigned",
      requestedByUser: true,
      personTask: true,
      readinessRank: 1,
      priorityRank: 2,
      createdAt: clock("08:52"),
    });

    const queue = [monitorOnPersonTask, timerOnPersonTask, routineBackground, chatReopen, userAssigned, chatComment];
    const criticalMonitor = { ...monitorOnPersonTask, priorityRank: 0 };
    const mixed = [chatComment, criticalMonitor];
    const counters = { now: at, startsSinceRecovery: 0, startsSinceOldest: 0 };
    expect(orderQueuedRunsForDispatch(mixed, counters)[0]?.id).toBe(criticalMonitor.id);
    expect(queuedRunDispatchLine(mixed, counters)[0]?.id).toBe(criticalMonitor.id);

    const ordered = orderQueuedRunsForDispatch(queue, { now: at, startsSinceRecovery: 0, startsSinceOldest: 0 });
    expect(ordered.slice(0, 3).map((entry) => entry.id)).toEqual([chatComment.id, chatReopen.id, userAssigned.id]);
    expect(queuedRunDispatchLine(queue, { now: at, startsSinceRecovery: 0, startsSinceOldest: 0 }).slice(0, 3).map((entry) => entry.id)).toEqual([
      chatComment.id,
      chatReopen.id,
      userAssigned.id,
    ]);

    const agedQueue = [
      monitorOnPersonTask,
      ...Array.from({ length: 6 }, (_, index) =>
        make({
          wakeReason: "issue_commented",
          requestedByUser: true,
          personTask: true,
          readinessRank: 0,
          priorityRank: 2,
          createdAt: addMinutes(clock("08:45"), index),
        }),
      ),
    ];
    const agedOrder = orderQueuedRunsForDispatch(agedQueue, { now: at, startsSinceRecovery: 0, startsSinceOldest: 0 });
    expect(agedOrder.findIndex((entry) => entry.id === monitorOnPersonTask.id)).toBe(OLDEST_DISPATCH_SHARE - 1);
  });
});

describe("severity-first heartbeat queue dispatch (APP-5526)", () => {
  it("dispatches critical and high todo work ahead of medium and low in_progress monitor wakes", () => {
    const lowMonitor = run({ wakeReason: "issue_monitor_due", readinessRank: 0, priorityRank: 3, createdAt: minutesAgo(30) });
    const medMonitor = run({ wakeReason: "issue_monitor_due", readinessRank: 0, priorityRank: 2, createdAt: minutesAgo(20) });
    const highTodo = run({ wakeReason: "issue_assigned", readinessRank: 1, priorityRank: 1, createdAt: minutesAgo(5) });
    const criticalTodo = run({ wakeReason: "issue_assigned", readinessRank: 1, priorityRank: 0, createdAt: minutesAgo(1) });
    const input = { now, startsSinceRecovery: 0, startsSinceOldest: 0 };
    const ordered = orderQueuedRunsForDispatch([lowMonitor, medMonitor, highTodo, criticalTodo], input);
    expect(ordered.map(entry => entry.id)).toEqual([criticalTodo.id, highTodo.id, medMonitor.id, lowMonitor.id]);
    expect(queuedRunDispatchLine([lowMonitor, medMonitor, highTodo, criticalTodo], input).map(entry => entry.id))
      .toEqual(ordered.map(entry => entry.id));
  });

  it("dispatches agent-filed critical and high work ahead of low and medium personTask descendants", () => {
    const lowEpicChild = run({ wakeReason: "issue_assigned", personTask: true, readinessRank: 0, priorityRank: 3, createdAt: minutesAgo(50) });
    const medEpicChild = run({ wakeReason: "issue_monitor_due", personTask: true, readinessRank: 0, priorityRank: 2, createdAt: minutesAgo(40) });
    const highIncident = run({ wakeReason: "issue_assigned", personTask: false, readinessRank: 1, priorityRank: 1, createdAt: minutesAgo(2) });
    const criticalIncident = run({ wakeReason: "issue_assigned", personTask: false, readinessRank: 1, priorityRank: 0, createdAt: minutesAgo(1) });
    const ordered = orderQueuedRunsForDispatch([lowEpicChild, medEpicChild, highIncident, criticalIncident], { now, startsSinceRecovery: 0 });
    expect(ordered.map(entry => entry.id)).toEqual([criticalIncident.id, highIncident.id, medEpicChild.id, lowEpicChild.id]);
  });

  it("never lets aged medium or low runs steal oldest-run turns while critical or high runs wait, while still aging within the highest priority", () => {
    const agedLow = run({ wakeReason: "issue_monitor_due", personTask: true, readinessRank: 0, priorityRank: 3, createdAt: minutesAgo(300) });
    const agedMed = run({ wakeReason: "issue_monitor_due", personTask: true, readinessRank: 0, priorityRank: 2, createdAt: minutesAgo(250) });
    const agedHighTodo = run({ wakeReason: "issue_assigned", readinessRank: 1, priorityRank: 1, createdAt: minutesAgo(180) });
    const freshHighInProgress = Array.from({ length: 5 }, (_, i) =>
      run({ wakeReason: "issue_assigned", readinessRank: 0, priorityRank: 1, createdAt: minutesAgo(5 - i) }));
    const criticalTodo = run({ wakeReason: "issue_assigned", readinessRank: 1, priorityRank: 0, createdAt: minutesAgo(1) });

    // Even with oldest share due, critical runs first, then aged high todo gets its share ahead of later high runs,
    // and aged medium/low stay strictly behind ALL critical and high runs.
    const queue = [agedLow, agedMed, agedHighTodo, ...freshHighInProgress, criticalTodo];
    const input = { now, startsSinceRecovery: 0, startsSinceOldest: OLDEST_DISPATCH_SHARE - 1 };
    const ordered = orderQueuedRunsForDispatch(queue, input);
    expect(queuedRunDispatchLine(queue, input).map(entry => entry.id)).toEqual(ordered.map(entry => entry.id));

    expect(ordered[0]!.id).toBe(criticalTodo.id);
    // All 6 high runs (including agedHighTodo) finish before agedMed and agedLow.
    const highSlice = ordered.slice(1, 7);
    expect(highSlice.every(entry => entry.priorityRank === 1)).toBe(true);
    // Aged high todo is promoted via oldest-run share within the high band rather than starving behind all 5 fresh high in_progress runs.
    expect(highSlice.findIndex(entry => entry.id === agedHighTodo.id)).toBeLessThan(OLDEST_DISPATCH_SHARE);
    expect(ordered.slice(7).map(entry => entry.id)).toEqual([agedMed.id, agedLow.id]);
  });

  it("keeps the critical band's own recovery cadence while older low-priority recovery waits", () => {
    const low = { ...backlogRecovery(120), priorityRank: 3 };
    const work = Array.from({ length: 6 }, () => run({ wakeReason: "issue_assigned", priorityRank: 0 }));
    const critical = Array.from({ length: 2 }, () => ({ ...backlogRecovery(5), priorityRank: 0 }));
    const queue = [low, ...work, ...critical];
    const input = { now, startsSinceRecovery: 0 };
    const ordered = orderQueuedRunsForDispatch(queue, input);
    expect(ordered).toEqual([...work.slice(0, 3), critical[0], ...work.slice(3), critical[1], low]);
    expect(queuedRunDispatchLine(queue, input)).toEqual(ordered);
  });

  it("does not give a fresh critical recovery credit for starts before it was queued", () => {
    const low = { ...backlogRecovery(120), priorityRank: 3 };
    const critical = { ...backlogRecovery(5), priorityRank: 0 };
    const work = run({ wakeReason: "issue_assigned", priorityRank: 0 });
    const history = [10, 20, 30].map(age => ({ ...queuedRunStartOf(work, now), startedAt: minutesAgo(age) }));
    const queue = [low, work, critical];
    const input = { now, ...dispatchCountersFromStarts(queue, history, now) };
    expect(input.startsSinceAgedRecovery).toBe(3);
    expect(input.startsSinceRecovery).toBe(0);
    expect(orderQueuedRunsForDispatch(queue, input)).toEqual([work, critical, low]);
  });

  it("keeps a fresh lower-priority wake in its band even when its source ended hours ago", () => {
    const high = run({ wakeReason: "issue_assigned", priorityRank: 1 });
    const fresh = { ...backlogRecovery(59), priorityRank: 3 };
    expect(dispatchHistoryStart([fresh, high], now)).toBeNull();
    expect(orderQueuedRunsForDispatch([fresh, high], { now, startsSinceRecovery: RECOVERY_DISPATCH_SHARE - 1 })).toEqual([high, fresh]);
  });

  it("starts a 35-hour-old low recovery fourth behind a stream of high assignments", () => {
    const aged = run({ wakeReason: "issue_continuation_needed", priorityRank: 3, createdAt: minutesAgo(35 * 60) });
    const high = Array.from({ length: 40 }, () => run({ wakeReason: "issue_assigned", priorityRank: 1, createdAt: minutesAgo(1) }));
    const queue = [aged, ...high];
    const input = { now, startsSinceRecovery: 0, startsSinceOldest: 0 };
    const ordered = orderQueuedRunsForDispatch(queue, input);
    expect(ordered.indexOf(aged)).toBe(RECOVERY_DISPATCH_SHARE - 1);
    expect(queuedRunDispatchLine(queue, input)).toEqual(ordered);
    expect(dispatchHistoryStart(queue, now)).toEqual(aged.createdAt);
  });

  it.each(["issue_assigned", "issue_recovery_action_restored"])(
    "drains a full recovery queue oldest first across dispatch passes with fresh high %s arrivals", wakeReason => {
      const old = [160, 120, 60].map((age, i) => ({ ...backlogRecovery(age), priorityRank: i === 1 ? 2 : 3 }));
      let queue: QueuedRunDispatchFacts[] = [...old].reverse();
      const started: QueuedRunDispatchFacts[] = [];
      for (let step = 0; step < old.length * RECOVERY_DISPATCH_SHARE; step += 1) {
        queue.push(run({ wakeReason, priorityRank: 1, createdAt: minutesAgo(1) }));
        const since = dispatchHistoryStart(queue, now);
        const history = since ? started.slice(-RECOVERY_DISPATCH_SHARE).reverse()
          .map(entry => ({ ...queuedRunStartOf(entry, now), startedAt: now })) : [];
        const input = { now, ...dispatchCountersFromStarts(queue, history, now) };
        const next = createQueuedRunDispatcher(queue, input).next()!;
        expect(queuedRunDispatchLine(queue, input)[0]).toBe(next);
        started.push(next);
        queue = queue.filter(entry => entry !== next);
      }
      expect(started.filter(entry => entry.priorityRank > 1)).toEqual(old);
      expect(started.filter((_, i) => (i + 1) % RECOVERY_DISPATCH_SHARE === 0)).toEqual(old);
    },
  );

  it("holds the cross-band turn for critical work and explicit requests, then serves the overdue recovery", () => {
    const aged = { ...backlogRecovery(90), priorityRank: 3 };
    const critical = run({ wakeReason: "issue_assigned", priorityRank: 0 });
    const person = { ...personRetry(), priorityRank: 1 };
    const high = run({ wakeReason: "issue_assigned", priorityRank: 1 });
    const input = { now, startsSinceRecovery: RECOVERY_DISPATCH_SHARE - 1 };
    const queue = [aged, person, high, critical];
    expect(orderQueuedRunsForDispatch(queue, input)).toEqual([critical, person, aged, high]);
    expect(queuedRunDispatchLine(queue, input)).toEqual([critical, person, aged, high]);
  });

  it("honors an oldest-work turn due at the same time without losing the recovery turn", () => {
    const aged = { ...backlogRecovery(90), priorityRank: 3 };
    const oldWork = run({ wakeReason: "issue_assigned", priorityRank: 1, readinessRank: 1, createdAt: minutesAgo(80) });
    const fresh = run({ wakeReason: "issue_assigned", priorityRank: 1 });
    const input = { now, startsSinceRecovery: RECOVERY_DISPATCH_SHARE - 1, startsSinceOldest: OLDEST_DISPATCH_SHARE - 1 };
    const queue = [fresh, oldWork, aged];
    expect(orderQueuedRunsForDispatch(queue, input)).toEqual([oldWork, aged, fresh]);
    expect(queuedRunDispatchLine(queue, input)).toEqual([oldWork, aged, fresh]);
  });

  it("allows only one competing oldest turn when older monitors become ready between passes", () => {
    const aged = { ...backlogRecovery(200), priorityRank: 3 };
    const first = run({ wakeReason: "issue_monitor_due", priorityRank: 1, createdAt: minutesAgo(90) });
    const newlyReady = run({ wakeReason: "issue_monitor_due", priorityRank: 1, createdAt: minutesAgo(120) });
    const history = [1, 2, 3].map(age => queuedRunStartOf(run({ wakeReason: "issue_assigned", createdAt: minutesAgo(age) }), now));
    const input = { now, ...dispatchCountersFromStarts([aged, first], history, now) };
    expect(orderQueuedRunsForDispatch([aged, first], input)[0]).toBe(first);

    // A second monitor was held. It is older than the previous one, so the
    // oldest-work counter will be due again on this newly rebuilt pass.
    history.unshift(queuedRunStartOf(first, now));
    const queue = [aged, newlyReady];
    const next = { now, ...dispatchCountersFromStarts(queue, history, now) };
    expect(orderQueuedRunsForDispatch(queue, next)).toEqual([aged, newlyReady]);
    expect(queuedRunDispatchLine(queue, next)).toEqual([aged, newlyReady]);
  });

  it("ignores blocked, backed-off and clean continuations, then uses the original queue age when a hold clears", () => {
    const held = { ...backlogRecovery(160), priorityRank: 3, readinessRank: 3 };
    const deferred = { ...backlogRecovery(170), priorityRank: 2, shareDeferred: true };
    const clean = run({ wakeReason: "issue_continuation_needed", priorityRank: 3, cleanContinuation: true, createdAt: minutesAgo(180) });
    const high = run({ wakeReason: "issue_assigned", priorityRank: 1 });
    const queue = [held, deferred, clean, high];
    const input = { now, startsSinceRecovery: RECOVERY_DISPATCH_SHARE - 1 };
    expect(dispatchHistoryStart(queue, now)).toBeNull();
    expect(orderQueuedRunsForDispatch(queue, input)[0]).toBe(high);
    expect(queuedRunDispatchLine(queue, input).at(-1)).toBe(held);

    held.readinessRank = 1;
    expect(dispatchHistoryStart(queue, now)).toEqual(held.createdAt);
    expect(orderQueuedRunsForDispatch(queue, input)[0]).toBe(held);
    expect(queuedRunDispatchLine(queue, input)[0]).toBe(held);
  });

  it("keeps an unclaimed turn available for the next eligible recovery across priorities", () => {
    const high = run({ wakeReason: "issue_assigned", priorityRank: 1 });
    const stuck = { ...backlogRecovery(95), priorityRank: 3 };
    const other = backlogRecovery(90);
    const dispatcher = createQueuedRunDispatcher([high, other, stuck], { now, startsSinceRecovery: RECOVERY_DISPATCH_SHARE - 1 });
    expect(dispatcher.next()).toBe(stuck);
    expect(dispatcher.next()).toBe(other);
    dispatcher.claimed(other);
    expect(dispatcher.next()).toBe(high);
  });

  it("still keeps dependency-blocked critical runs behind ready low runs", () => {
    const blockedCritical = run({ wakeReason: "task_retry", requestedByUser: true, priorityRank: 0, readinessRank: 3, createdAt: minutesAgo(1) });
    const readyLow = run({ wakeReason: "issue_recovery_action_restored", priorityRank: 3, readinessRank: 1, createdAt: minutesAgo(2) });
    const ordered = orderQueuedRunsForDispatch([blockedCritical, readyLow], { now, startsSinceRecovery: 0 });
    expect(ordered.map(entry => entry.id)).toEqual([readyLow.id, blockedCritical.id]);
  });
});

describe("bounded 6h cross-priority anti-starvation share (APP-7366)", () => {
  it("starts a 7h-old ready low assignment within CROSS_PRIORITY_DISPATCH_SHARE behind a continuous stream of high assignments", () => {
    const agedLow = run({ wakeReason: "issue_assigned", priorityRank: 3, readinessRank: 1, createdAt: minutesAgo(7 * 60) });
    const high = Array.from({ length: 20 }, () => run({ wakeReason: "issue_assigned", priorityRank: 1, readinessRank: 0, createdAt: minutesAgo(1) }));
    const queue = [agedLow, ...high];
    const input = { now, startsSinceRecovery: 0, startsSinceOldest: 0, startsSinceCrossPriorityAged: 0 };
    const ordered = orderQueuedRunsForDispatch(queue, input);
    expect(hasQueuedRunCrossPriorityAged(agedLow, now)).toBe(true);
    expect(crossPriorityAgedCandidate(queue, now)).toBe(agedLow);
    expect(dispatchHistoryStart(queue, now)).toEqual(agedLow.createdAt);
    expect(ordered.indexOf(agedLow)).toBe(CROSS_PRIORITY_DISPATCH_SHARE - 1);
    expect(queuedRunDispatchLine(queue, input)).toEqual(ordered);
  });

  it("drains starving medium and low runs oldest first across dispatch passes with continuous high arrivals", () => {
    const starving = [
      run({ wakeReason: "issue_assigned", priorityRank: 3, readinessRank: 1, createdAt: minutesAgo(9 * 60) }),
      run({ wakeReason: "issue_commented", priorityRank: 2, readinessRank: 1, createdAt: minutesAgo(8 * 60) }),
      run({ wakeReason: "issue_monitor_due", priorityRank: 3, readinessRank: 0, createdAt: minutesAgo(7 * 60) }),
    ];
    let queue: QueuedRunDispatchFacts[] = [...starving].reverse();
    const started: QueuedRunDispatchFacts[] = [];
    for (let step = 0; step < starving.length * CROSS_PRIORITY_DISPATCH_SHARE; step += 1) {
      queue.push(run({ wakeReason: "issue_assigned", priorityRank: 1, readinessRank: 0, createdAt: minutesAgo(1) }));
      const since = dispatchHistoryStart(queue, now);
      const history = since
        ? started.slice(-CROSS_PRIORITY_DISPATCH_SHARE).reverse().map(entry => ({ ...queuedRunStartOf(entry, now), startedAt: now }))
        : [];
      const input = { now, ...dispatchCountersFromStarts(queue, history, now) };
      const next = createQueuedRunDispatcher(queue, input).next()!;
      expect(queuedRunDispatchLine(queue, input)[0]).toBe(next);
      started.push(next);
      queue = queue.filter(entry => entry !== next);
    }
    expect(started.filter(entry => entry.priorityRank > 1)).toEqual(starving);
    expect(started.filter((_, i) => (i + 1) % CROSS_PRIORITY_DISPATCH_SHARE === 0)).toEqual(starving);
  });

  it("does not promote ready medium or low runs before CROSS_PRIORITY_AGING_MS", () => {
    const justUnder = run({
      wakeReason: "issue_assigned",
      priorityRank: 3,
      readinessRank: 1,
      createdAt: new Date(now.getTime() - CROSS_PRIORITY_AGING_MS + 60_000),
    });
    const high = run({ wakeReason: "issue_assigned", priorityRank: 1, createdAt: minutesAgo(1) });
    expect(hasQueuedRunCrossPriorityAged(justUnder, now)).toBe(false);
    expect(crossPriorityAgedCandidate([justUnder, high], now)).toBeNull();
    expect(dispatchHistoryStart([justUnder, high], now)).toBeNull();
    const input = { now, startsSinceRecovery: 0, startsSinceCrossPriorityAged: CROSS_PRIORITY_DISPATCH_SHARE - 1 };
    expect(orderQueuedRunsForDispatch([justUnder, high], input)).toEqual([high, justUnder]);
    expect(queuedRunDispatchLine([justUnder, high], input)).toEqual([high, justUnder]);
  });

  it("never preempts critical work or explicit person requests in the active priority band, then serves the overdue run", () => {
    const agedLow = run({ wakeReason: "issue_assigned", priorityRank: 3, readinessRank: 1, createdAt: minutesAgo(7 * 60) });
    const critical = run({ wakeReason: "issue_assigned", priorityRank: 0, createdAt: minutesAgo(1) });
    const personHigh = { ...personRetry(), priorityRank: 1 };
    const high = run({ wakeReason: "issue_assigned", priorityRank: 1, createdAt: minutesAgo(1) });
    const input = { now, startsSinceRecovery: 0, startsSinceCrossPriorityAged: CROSS_PRIORITY_DISPATCH_SHARE - 1 };
    const queue = [agedLow, personHigh, high, critical];
    expect(orderQueuedRunsForDispatch(queue, input)).toEqual([critical, personHigh, agedLow, high]);
    expect(queuedRunDispatchLine(queue, input)).toEqual([critical, personHigh, agedLow, high]);
  });

  it("prefers personTask over older agent work and never lets a lower-priority explicit person request self-block", () => {
    const agedLowAgent = run({ wakeReason: "issue_assigned", priorityRank: 3, readinessRank: 1, createdAt: minutesAgo(9 * 60) });
    const agedLowPersonTask = run({ wakeReason: "issue_assigned", priorityRank: 3, personTask: true, readinessRank: 1, createdAt: minutesAgo(7 * 60) });
    const high = Array.from({ length: 12 }, () => run({ wakeReason: "issue_assigned", priorityRank: 1, createdAt: minutesAgo(1) }));
    const queue = [agedLowAgent, agedLowPersonTask, ...high];
    expect(crossPriorityAgedCandidate(queue, now)).toBe(agedLowPersonTask);
    const input = { now, startsSinceRecovery: 0, startsSinceCrossPriorityAged: 0 };
    const ordered = orderQueuedRunsForDispatch(queue, input);
    expect(ordered.indexOf(agedLowPersonTask)).toBe(CROSS_PRIORITY_DISPATCH_SHARE - 1);
    expect(ordered.indexOf(agedLowAgent)).toBe(2 * CROSS_PRIORITY_DISPATCH_SHARE - 1);
    expect(queuedRunDispatchLine(queue, input)).toEqual(ordered);

    // An explicit person-requested low run waiting 7h behind high agent work must not hold itself back.
    const agedLowExplicitPerson = run({ wakeReason: "task_retry", requestedByUser: true, priorityRank: 3, createdAt: minutesAgo(7 * 60) });
    const personQueue = [agedLowExplicitPerson, ...high.slice(0, 8)];
    const personOrdered = orderQueuedRunsForDispatch(personQueue, input);
    expect(personOrdered.indexOf(agedLowExplicitPerson)).toBe(CROSS_PRIORITY_DISPATCH_SHARE - 1);
    expect(queuedRunDispatchLine(personQueue, input)).toEqual(personOrdered);
  });

  it("does not let older aged system recovery starts reset or starve the cross-priority non-recovery share", () => {
    const agedLowWork = run({ wakeReason: "issue_assigned", priorityRank: 3, readinessRank: 1, createdAt: minutesAgo(7 * 60) });
    const agedRecovery = Array.from({ length: 5 }, (_, i) =>
      run({ wakeReason: "issue_continuation_needed", priorityRank: 3, createdAt: minutesAgo(10 * 60 - i * 5), sourceEndedAt: minutesAgo(10 * 60 + 2) }));
    let queue: QueuedRunDispatchFacts[] = [agedLowWork, ...agedRecovery];
    const started: QueuedRunDispatchFacts[] = [];
    for (let step = 0; step < CROSS_PRIORITY_DISPATCH_SHARE + 2; step += 1) {
      queue.push(run({ wakeReason: "issue_assigned", priorityRank: 1, createdAt: minutesAgo(1) }));
      const since = dispatchHistoryStart(queue, now);
      const history = since
        ? started.slice(-CROSS_PRIORITY_DISPATCH_SHARE).reverse().map(entry => ({ ...queuedRunStartOf(entry, now), startedAt: now }))
        : [];
      const input = { now, ...dispatchCountersFromStarts(queue, history, now) };
      const next = createQueuedRunDispatcher(queue, input).next()!;
      expect(queuedRunDispatchLine(queue, input)[0]).toBe(next);
      started.push(next);
      queue = queue.filter(entry => entry !== next);
    }
    expect(started.indexOf(agedRecovery[0]!)).toBe(RECOVERY_DISPATCH_SHARE - 1);
    expect(started.indexOf(agedLowWork)).toBe(CROSS_PRIORITY_DISPATCH_SHARE - 1);
  });

  it("honors a simultaneous in-band oldest turn at most once without starving an overdue cross-priority run", () => {
    const agedLow = run({ wakeReason: "issue_assigned", priorityRank: 3, readinessRank: 1, createdAt: minutesAgo(7 * 60) });
    const oldHigh = run({ wakeReason: "issue_assigned", priorityRank: 1, readinessRank: 1, createdAt: minutesAgo(120) });
    const freshHigh = run({ wakeReason: "issue_assigned", priorityRank: 1, readinessRank: 0, createdAt: minutesAgo(1) });
    const input = {
      now,
      startsSinceRecovery: 0,
      startsSinceOldest: OLDEST_DISPATCH_SHARE - 1,
      startsSinceCrossPriorityAged: CROSS_PRIORITY_DISPATCH_SHARE - 1,
    };
    const queue = [freshHigh, oldHigh, agedLow];
    expect(orderQueuedRunsForDispatch(queue, input)).toEqual([oldHigh, agedLow, freshHigh]);
    expect(queuedRunDispatchLine(queue, input)).toEqual([oldHigh, agedLow, freshHigh]);

    // If an even older high monitor becomes ready on the next pass, the overdue cross-priority run goes first.
    const newlyReadyHigh = run({ wakeReason: "issue_monitor_due", priorityRank: 1, createdAt: minutesAgo(150) });
    const history = [
      queuedRunStartOf(oldHigh, now),
      ...Array.from({ length: CROSS_PRIORITY_DISPATCH_SHARE - 1 }, (_, i) =>
        queuedRunStartOf(run({ wakeReason: "issue_assigned", priorityRank: 1, createdAt: minutesAgo(i + 1) }), now)),
    ];
    const nextQueue = [agedLow, newlyReadyHigh];
    const nextInput = { now, ...dispatchCountersFromStarts(nextQueue, history, now) };
    expect(nextInput.startsSinceCrossPriorityAged).toBe(CROSS_PRIORITY_DISPATCH_SHARE);
    expect(orderQueuedRunsForDispatch(nextQueue, nextInput)).toEqual([agedLow, newlyReadyHigh]);
    expect(queuedRunDispatchLine(nextQueue, nextInput)).toEqual([agedLow, newlyReadyHigh]);
  });

  it("ignores blocked and deferred runs, promotes clean continuations, and passes an unclaimed turn to the next eligible run", () => {
    const blocked = run({ wakeReason: "issue_assigned", priorityRank: 3, readinessRank: 3, createdAt: minutesAgo(8 * 60) });
    const deferred = run({ wakeReason: "issue_assigned", priorityRank: 2, shareDeferred: true, createdAt: minutesAgo(8 * 60) });
    const stuck = run({ wakeReason: "issue_assigned", priorityRank: 3, createdAt: minutesAgo(7 * 60 + 30) });
    const clean = run({ wakeReason: "issue_continuation_needed", priorityRank: 3, cleanContinuation: true, createdAt: minutesAgo(7 * 60) });
    const younger = run({ wakeReason: "issue_assigned", priorityRank: 3, createdAt: minutesAgo(6 * 60 + 30) });
    const high = run({ wakeReason: "issue_assigned", priorityRank: 1, createdAt: minutesAgo(1) });

    const dispatcher = createQueuedRunDispatcher([blocked, deferred, high, younger, clean, stuck], {
      now,
      startsSinceRecovery: 0,
      startsSinceCrossPriorityAged: CROSS_PRIORITY_DISPATCH_SHARE - 1,
    });
    expect(dispatcher.next()).toBe(stuck);
    // Unclaimed turn stays available for the next eligible aged run (clean continuation).
    expect(dispatcher.next()).toBe(clean);
    dispatcher.claimed(clean);
    // Clean continuation spent the cross-priority turn, so high goes next.
    expect(dispatcher.next()).toBe(high);
    // Persisted start history agrees that the clean continuation served younger aged runs.
    const counters = dispatchCountersFromStarts([younger, high], [queuedRunStartOf(clean, now)], now);
    expect(counters.startsSinceCrossPriorityAged).toBe(0);
  });
});

describe("unblocker-first heartbeat queue dispatch", () => {
  it("ranks a ready unblocker ahead of every non-unblocker, even in_progress, higher-priority, person-requested, or share-due runs", () => {
    const olderInProgress = run({ wakeReason: "issue_assigned", readinessRank: 0, priorityRank: 1, createdAt: minutesAgo(300) });
    const criticalNormal = run({ wakeReason: "issue_assigned", readinessRank: 0, priorityRank: 0, createdAt: minutesAgo(120) });
    const personNormal = run({ wakeReason: "task_retry", requestedByUser: true, readinessRank: 0, priorityRank: 1, createdAt: minutesAgo(90) });
    const agedRecovery = run({ wakeReason: "issue_continuation_needed", readinessRank: 0, priorityRank: 3, createdAt: minutesAgo(240), sourceEndedAt: minutesAgo(245) });
    const agedLow = run({ wakeReason: "issue_assigned", readinessRank: 1, priorityRank: 3, createdAt: minutesAgo(8 * 60) });
    const newerUnblocker = run({ wakeReason: "issue_assigned", readinessRank: 1, priorityRank: 2, createdAt: minutesAgo(1), isUnblocker: true });

    const queue = [olderInProgress, criticalNormal, personNormal, agedRecovery, agedLow, newerUnblocker];
    const input = {
      now,
      startsSinceRecovery: RECOVERY_DISPATCH_SHARE - 1,
      startsSinceOldest: OLDEST_DISPATCH_SHARE - 1,
      startsSinceCrossPriorityAged: CROSS_PRIORITY_DISPATCH_SHARE - 1,
    };
    const ordered = orderQueuedRunsForDispatch(queue, input);
    expect(ordered[0]).toBe(newerUnblocker);
    expect(queuedRunDispatchLine(queue, input)).toEqual(ordered);
  });

  it("keeps existing order among ready unblockers (priority, class, in_progress before todo, then createdAt)", () => {
    const olderTodoHigh = run({ wakeReason: "issue_assigned", readinessRank: 1, priorityRank: 1, createdAt: minutesAgo(30), isUnblocker: true });
    const newerInProgressHigh = run({ wakeReason: "issue_assigned", readinessRank: 0, priorityRank: 1, createdAt: minutesAgo(5), isUnblocker: true });
    const olderInProgressHigh = run({ wakeReason: "issue_assigned", readinessRank: 0, priorityRank: 1, createdAt: minutesAgo(20), isUnblocker: true });
    const criticalTodo = run({ wakeReason: "issue_assigned", readinessRank: 1, priorityRank: 0, createdAt: minutesAgo(1), isUnblocker: true });
    const normalCriticalInProgress = run({ wakeReason: "issue_assigned", readinessRank: 0, priorityRank: 0, createdAt: minutesAgo(60) });

    const queue = [normalCriticalInProgress, olderTodoHigh, newerInProgressHigh, olderInProgressHigh, criticalTodo];
    const input = { now, startsSinceRecovery: 0, startsSinceOldest: 0 };
    const ordered = orderQueuedRunsForDispatch(queue, input);
    expect(ordered.map(entry => entry.id)).toEqual([
      criticalTodo.id,
      olderInProgressHigh.id,
      newerInProgressHigh.id,
      olderTodoHigh.id,
      normalCriticalInProgress.id,
    ]);
    expect(queuedRunDispatchLine(queue, input)).toEqual(ordered);
  });

  it("keeps dependency-blocked unblockers last, behind ready non-unblockers", () => {
    const blockedUnblocker = run({ wakeReason: "issue_assigned", readinessRank: 3, priorityRank: 0, createdAt: minutesAgo(60), isUnblocker: true });
    const readyNormal = run({ wakeReason: "issue_assigned", readinessRank: 1, priorityRank: 3, createdAt: minutesAgo(1) });

    const queue = [blockedUnblocker, readyNormal];
    const input = { now, startsSinceRecovery: 0, startsSinceOldest: 0 };
    const ordered = orderQueuedRunsForDispatch(queue, input);
    expect(ordered.map(entry => entry.id)).toEqual([readyNormal.id, blockedUnblocker.id]);
    expect(queuedRunDispatchLine(queue, input)).toEqual(ordered);
  });
});

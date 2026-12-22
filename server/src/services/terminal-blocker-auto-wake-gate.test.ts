import { describe, expect, it } from "vitest";
import {
  decideTerminalBlockerAutoWake,
  DEFAULT_BLOCKER_MANAGER_ESCALATION_SLA_MS,
  hasUnresolvedUpstreamTerminalBlocker,
  isTerminalBlockerManagerWakeContext,
  reachableManager,
  resolveBlockerManagerEscalationSlaMs,
  TERMINAL_BLOCKER_AUTO_WAKE,
  terminalBlockerAutoWakeHoldsCard,
  terminalBlockerAutoWakeWhyNow,
  terminalBlockerManagerEscalationSlaExpired,
  terminalBlockerRequiresAttention,
  terminalBlockerRoutesToBoard,
  type TerminalBlockerAutoWakeFacts,
  type TerminalBlockerRouting,
} from "./attention-source-eligibility.js";

const NOW = Date.parse("2026-11-28T03:00:00.000Z");
const MINUTE = 60_000;
const agentId = "11111111-1111-4111-8111-111111111111";

function facts(overrides: Partial<Omit<TerminalBlockerAutoWakeFacts, "issue">> & { issue?: Partial<TerminalBlockerAutoWakeFacts["issue"]> } = {}): TerminalBlockerAutoWakeFacts {
  const { issue, ...rest } = overrides;
  return {
    issue: { status: "in_review", statusVersion: 3, assigneeAgentId: agentId, assigneeUserId: null, reviewPolicy: null,
      executionState: null, hiddenAt: null, ...issue },
    agent: { id: agentId, name: "Code Reviewer", status: "idle", wakeOnDemand: true },
    blocksOpenWork: true,
    active: false,
    lastActivityAt: NOW - 10 * MINUTE,
    attempts: 0,
    ...rest,
  };
}

const stranded = { state: "stalled", blockingTreeLive: false };
/** An agent-owned blocker whose owner has no manager: the board is the manager. */
const toBoard: TerminalBlockerRouting = { assigneeAgentId: agentId, assigneeUserId: null, managerAgentId: null, blocksTasks: true };

describe("terminal blocker auto-wake gate", () => {
  it("holds the card while the first wake is not yet due, and wakes once it is", () => {
    const quiet = decideTerminalBlockerAutoWake(facts({ lastActivityAt: NOW - 2 * MINUTE }), NOW);
    expect(quiet).toMatchObject({ kind: "pending", attempt: 1, dueAt: NOW + 3 * MINUTE, overdue: false });
    expect(terminalBlockerRequiresAttention(stranded, quiet, toBoard)).toBe(false);

    const due = decideTerminalBlockerAutoWake(facts({ lastActivityAt: NOW - 6 * MINUTE }), NOW);
    expect(due).toMatchObject({ kind: "pending", attempt: 1, fingerprint: `in_review.3.${agentId}`, status: "in_review", statusVersion: 3 });
    expect(due.kind === "pending" && due.dueAt <= NOW).toBe(true);
    expect(terminalBlockerAutoWakeHoldsCard(due)).toBe(true);
  });

  it("backs off before the second attempt and surfaces once attempts are used up", () => {
    const second = decideTerminalBlockerAutoWake(facts({ attempts: 1, lastActivityAt: NOW - 5 * MINUTE }), NOW);
    expect(second).toMatchObject({ kind: "pending", attempt: 2, dueAt: NOW + 10 * MINUTE });

    const exhausted = decideTerminalBlockerAutoWake(facts({ attempts: TERMINAL_BLOCKER_AUTO_WAKE.maxAttempts }), NOW);
    expect(exhausted).toMatchObject({ kind: "exhausted", attempts: 2, agentName: "Code Reviewer" });
    expect(terminalBlockerRequiresAttention(stranded, exhausted, toBoard)).toBe(true);
    expect(terminalBlockerAutoWakeWhyNow(exhausted)).toBe("Auto-woke Code Reviewer 2×, no progress.");
  });

  it("holds the card while a run or wake is in flight", () => {
    const active = decideTerminalBlockerAutoWake(facts({ active: true, attempts: 1 }), NOW);
    expect(active).toEqual({ kind: "active" });
    expect(terminalBlockerRequiresAttention(stranded, active, toBoard)).toBe(false);
  });

  it("stops holding the card when a due wake was never sent", () => {
    const overdue = decideTerminalBlockerAutoWake(facts({ lastActivityAt: NOW - 30 * MINUTE }), NOW);
    expect(overdue).toMatchObject({ kind: "pending", overdue: true });
    expect(terminalBlockerRequiresAttention(stranded, overdue, toBoard)).toBe(true);
    expect(terminalBlockerAutoWakeWhyNow(overdue)).toBe("Auto-wake of Code Reviewer is overdue.");
  });

  it.each([
    ["user-owned", facts({ issue: { assigneeAgentId: null, assigneeUserId: "user-1" } }), "user_owned"],
    ["unassigned", facts({ issue: { assigneeAgentId: null } }), "unassigned"],
    ["paused agent", facts({ agent: { id: agentId, name: "R", status: "paused", wakeOnDemand: true } }), "agent_unavailable"],
    ["errored agent", facts({ agent: { id: agentId, name: "R", status: "error", wakeOnDemand: true } }), "agent_unavailable"],
    ["terminated agent", facts({ agent: { id: agentId, name: "R", status: "terminated", wakeOnDemand: true } }), "agent_unavailable"],
    ["pending approval", facts({ agent: { id: agentId, name: "R", status: "pending_approval", wakeOnDemand: true } }), "agent_unavailable"],
    ["wake-on-demand off", facts({ agent: { id: agentId, name: "R", status: "idle", wakeOnDemand: false } }), "agent_takes_no_wakes"],
    ["cancelled blocker", facts({ issue: { status: "cancelled" } }), "not_agent_recoverable"],
    ["backlog blocker", facts({ issue: { status: "backlog" } }), "not_agent_recoverable"],
    ["human-only review", facts({ issue: { reviewPolicy: "human_only" } }), "human_review"],
    ["blocks nothing open", facts({ blocksOpenWork: false }), "not_blocking"],
  ])("needs a human right away for a %s blocker", (_label, input, reason) => {
    const state = decideTerminalBlockerAutoWake(input, NOW);
    expect(state).toEqual({ kind: "human", reason });
    expect(terminalBlockerRequiresAttention({ state: "needs_attention", blockingTreeLive: false }, state, toBoard)).toBe(true);
  });

  it("wakes a todo blocker too", () => {
    expect(decideTerminalBlockerAutoWake(facts({ issue: { status: "todo" } }), NOW)).toMatchObject({ kind: "pending", attempt: 1 });
  });

  it("never surfaces a card for a live blocking tree", () => {
    expect(terminalBlockerRequiresAttention({ state: "stalled", blockingTreeLive: true }, { kind: "human", reason: "unassigned" }, toBoard)).toBe(false);
  });
});

// APP-2066: 115/119 blocker_attention cards were agent-owned and 38 blocked no task.
describe("terminal blocker routing", () => {
  const managerId = "22222222-2222-4222-8222-222222222222";
  const route = (overrides: Partial<TerminalBlockerRouting>): TerminalBlockerRouting => ({ ...toBoard, ...overrides });

  it.each([
    ["an agent-owned blocker with a reachable manager", route({ managerAgentId: managerId }), false],
    ["an agent-owned blocker whose owner has no manager", route({}), true],
    ["an agent-owned blocker that blocks no task", route({ blocksTasks: false }), false],
    ["an unassigned blocker that blocks no task", route({ assigneeAgentId: null, blocksTasks: false }), false],
    ["a user-assigned blocker that blocks no task", route({ assigneeAgentId: null, assigneeUserId: "user-1", blocksTasks: false }), true],
    ["a user-assigned blocker", route({ assigneeAgentId: null, assigneeUserId: "user-1" }), true],
    ["an unassigned blocker", route({ assigneeAgentId: null }), true],
    ["an unread blocker", null, true],
  ])("routes %s to the board: %s", (_label, routing, board) => {
    expect(terminalBlockerRoutesToBoard(routing)).toBe(board);
    const exhausted = decideTerminalBlockerAutoWake(facts({ attempts: TERMINAL_BLOCKER_AUTO_WAKE.maxAttempts }), NOW);
    expect(terminalBlockerRequiresAttention(stranded, exhausted, routing)).toBe(board);
  });

  // APP-5695: bounded manager-escalation SLA and upstream terminal-blocker collapse.
  it("parses PAPERCLIP_BLOCKER_MANAGER_ESCALATION_SLA_MS and falls back to 24h on invalid values", () => {
    expect(DEFAULT_BLOCKER_MANAGER_ESCALATION_SLA_MS).toBe(24 * 60 * 60 * 1000);
    expect(resolveBlockerManagerEscalationSlaMs({})).toBe(DEFAULT_BLOCKER_MANAGER_ESCALATION_SLA_MS);
    expect(resolveBlockerManagerEscalationSlaMs({ PAPERCLIP_BLOCKER_MANAGER_ESCALATION_SLA_MS: "0" })).toBe(DEFAULT_BLOCKER_MANAGER_ESCALATION_SLA_MS);
    expect(resolveBlockerManagerEscalationSlaMs({ PAPERCLIP_BLOCKER_MANAGER_ESCALATION_SLA_MS: "-1000" })).toBe(DEFAULT_BLOCKER_MANAGER_ESCALATION_SLA_MS);
    expect(resolveBlockerManagerEscalationSlaMs({ PAPERCLIP_BLOCKER_MANAGER_ESCALATION_SLA_MS: "not-a-number" })).toBe(DEFAULT_BLOCKER_MANAGER_ESCALATION_SLA_MS);
    expect(resolveBlockerManagerEscalationSlaMs({ PAPERCLIP_BLOCKER_MANAGER_ESCALATION_SLA_MS: "3600000" })).toBe(3_600_000);
  });

  it("holds manager-escalated blockers during the SLA window and surfaces once expired without live work", () => {
    const HOUR = 60 * MINUTE;
    const exhausted = decideTerminalBlockerAutoWake(facts({ attempts: TERMINAL_BLOCKER_AUTO_WAKE.maxAttempts }), NOW);
    const withinSla = route({
      managerAgentId: managerId,
      managerEscalation: { escalatedAt: NOW - 23 * HOUR, active: false, managerAgentName: "CTO" },
    });
    expect(terminalBlockerManagerEscalationSlaExpired(withinSla, NOW)).toBe(false);
    expect(terminalBlockerRoutesToBoard(withinSla, NOW)).toBe(false);
    expect(terminalBlockerRequiresAttention(stranded, exhausted, withinSla, NOW)).toBe(false);

    const expiredActive = route({
      managerAgentId: managerId,
      managerEscalation: { escalatedAt: NOW - 25 * HOUR, active: true, managerAgentName: "CTO" },
    });
    expect(terminalBlockerManagerEscalationSlaExpired(expiredActive, NOW)).toBe(false);
    expect(terminalBlockerRoutesToBoard(expiredActive, NOW)).toBe(false);

    const expiredIdle = route({
      managerAgentId: managerId,
      managerEscalation: { escalatedAt: NOW - 25 * HOUR, active: false, managerAgentName: "CTO" },
    });
    expect(terminalBlockerManagerEscalationSlaExpired(expiredIdle, NOW)).toBe(true);
    expect(terminalBlockerRoutesToBoard(expiredIdle, NOW)).toBe(true);
    expect(terminalBlockerRequiresAttention(stranded, exhausted, expiredIdle, NOW)).toBe(true);
    expect(terminalBlockerAutoWakeWhyNow(exhausted, expiredIdle, NOW))
      .toBe("Manager escalation (CTO) unresolved for 25h.");

    const expiredMultiDay = route({
      managerAgentId: managerId,
      managerEscalation: { escalatedAt: NOW - 49 * HOUR, active: false, managerAgentName: "CTO" },
    });
    expect(terminalBlockerAutoWakeWhyNow(exhausted, expiredMultiDay, NOW))
      .toBe("Manager escalation (CTO) unresolved for 2d 1h.");
  });

  it("identifies unresolved upstream terminal blockers distinct from the issue itself", () => {
    expect(hasUnresolvedUpstreamTerminalBlocker("issue-1", null)).toBe(false);
    expect(hasUnresolvedUpstreamTerminalBlocker("issue-1", { terminalBlockerIssueId: null })).toBe(false);
    expect(hasUnresolvedUpstreamTerminalBlocker("issue-1", { terminalBlockerIssueId: "issue-1" })).toBe(false);
    expect(hasUnresolvedUpstreamTerminalBlocker("issue-1", { terminalBlockerIssueId: "root-1" })).toBe(true);
  });

  // APP-2322: walk up reportsTo to the first invokable manager, stopping on cycles/company boundaries.
  it("walks up reportsTo skipping non-invokable or wake-disabled managers and stops on cycles or cross-company links", () => {
    const companyA = "company-a";
    const companyB = "company-b";
    const mk = (
      id: string,
      status: string,
      reportsTo: string | null,
      options: { wakeOnDemand?: boolean; companyId?: string } = {},
    ) => ({
      id,
      status,
      reportsTo,
      companyId: options.companyId ?? companyA,
      runtimeConfig: options.wakeOnDemand === false ? { heartbeat: { wakeOnDemand: false } } : {},
    });

    const lead = mk("lead", "paused", "vp");
    const vp = mk("vp", "idle", "cto", { wakeOnDemand: false });
    const cto = mk("cto", "idle", null);
    const owner = { id: "eng", companyId: companyA, reportsTo: "lead" };
    const map = new Map([lead, vp, cto].map(agent => [agent.id, agent]));
    expect(reachableManager(owner, map)?.id).toBe("cto");

    // Terminated and errored intermediates are skipped too.
    const erroredMap = new Map([
      mk("lead", "error", "vp"),
      mk("vp", "terminated", "cto"),
      cto,
    ].map(agent => [agent.id, agent]));
    expect(reachableManager(owner, erroredMap)?.id).toBe("cto");

    // Cycle terminates cleanly with null.
    const cycleMap = new Map([
      mk("lead", "paused", "vp"),
      mk("vp", "paused", "lead"),
    ].map(agent => [agent.id, agent]));
    expect(reachableManager(owner, cycleMap)).toBeNull();

    // Self-link terminates with null.
    expect(reachableManager({ id: "self", companyId: companyA, reportsTo: "self" }, new Map([["self", mk("self", "idle", "self")]]))).toBeNull();

    // Cross-company manager stops walking and never returns another company's agent.
    const foreignMap = new Map([
      mk("lead", "paused", "foreign-cto"),
      mk("foreign-cto", "idle", null, { companyId: companyB }),
    ].map(agent => [agent.id, agent]));
    expect(reachableManager(owner, foreignMap)).toBeNull();
  });

  it("distinguishes manager escalation wake context from owner auto-wake context", () => {
    expect(isTerminalBlockerManagerWakeContext({
      wakeReason: "issue_terminal_blocker_stranded",
      terminalBlockerStranded: {
        terminalIssueId: "issue-1",
        escalation: { ownerAgentId: agentId, cause: "auto_wake_exhausted", ownerWakeAttempts: 2 },
      },
    })).toBe(true);
    expect(isTerminalBlockerManagerWakeContext({
      wakeReason: "issue_terminal_blocker_stranded",
      terminalBlockerStranded: { terminalIssueId: "issue-1", attempt: 1, maxAttempts: 2 },
    })).toBe(false);
    expect(isTerminalBlockerManagerWakeContext({
      wakeReason: "issue_assigned",
      terminalBlockerStranded: { escalation: { ownerAgentId: agentId } },
    })).toBe(false);
  });
});

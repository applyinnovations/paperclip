import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  type Db,
} from "@paperclipai/db";
import { attentionService } from "../services/attention.js";
import { issueService } from "../services/issues.js";
import { recoveryService } from "../services/recovery/service.js";
import {
  STRANDED_RUNTIME_RECOVERY_POLICY,
  STRANDED_RUNTIME_RECOVERY_WAKE_POLICY_TYPE,
  STRANDED_RUNTIME_RECOVERY_WAKE_REASON,
} from "../services/recovery/stranded-runtime-routing.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)(
  "stranded runtime recovery routing, burst debouncing, and auto-clear",
  () => {
    let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
    let db: Db;

    beforeAll(async () => {
      if (!external) temporary = await startEmbeddedPostgresTestDatabase("stranded-runtime-");
      db = createDb(external ?? temporary!.connectionString);
      db.$client.options.onnotice = () => {};
    }, 30_000);

    afterEach(async () => {
      vi.restoreAllMocks();
      await db.execute(sql`truncate companies cascade`);
    });

    afterAll(async () => {
      await db?.$client.end({ timeout: 1 });
      await temporary?.cleanup();
    });

    async function seedCompany(opts?: {
      withManager?: boolean;
      managerStatus?: "idle" | "paused";
      withPlatformReliability?: boolean;
      withUnrelatedExecutive?: boolean;
    }) {
      const companyId = randomUUID();
      const prefix = `SR${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
      await db.insert(companies).values({
        id: companyId,
        name: "Stranded Recovery Co",
        issuePrefix: prefix,
        requireBoardApprovalForNewAgents: false,
      });

      const managerId = opts?.withManager ? randomUUID() : null;
      if (managerId) {
        await db.insert(agents).values({
          id: managerId,
          companyId,
          name: "Engineering Manager",
          role: "cto",
          title: "Chief Technology Officer",
          status: opts?.managerStatus ?? "idle",
          adapterType: "codex_local",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        });
      }

      const reliabilityId = opts?.withPlatformReliability ? randomUUID() : null;
      if (reliabilityId) {
        await db.insert(agents).values({
          id: reliabilityId,
          companyId,
          name: "Platform Reliability",
          role: "agent",
          title: "Platform Reliability Engineer",
          status: "idle",
          adapterType: "codex_local",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        });
      }

      const executiveId = opts?.withUnrelatedExecutive ? randomUUID() : null;
      if (executiveId) {
        await db.insert(agents).values({
          id: executiveId,
          companyId,
          name: "Chief Executive",
          role: "ceo",
          title: "Chief Executive Officer",
          status: "idle",
          adapterType: "codex_local",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        });
      }

      const engineerId = randomUUID();
      await db.insert(agents).values({
        id: engineerId,
        companyId,
        name: "Builder",
        role: "engineer",
        title: "Software Engineer",
        status: "idle",
        reportsTo: managerId,
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });

      return { companyId, prefix, managerId, reliabilityId, executiveId, engineerId };
    }

    async function createIssueRow(input: {
      companyId: string;
      prefix: string;
      issueNumber: number;
      title: string;
      assigneeAgentId?: string | null;
      assigneeUserId?: string | null;
      status?: string;
      visibility?: "open" | "private";
    }) {
      const [row] = await db
        .insert(issues)
        .values({
          companyId: input.companyId,
          title: input.title,
          status: input.status ?? "in_progress",
          priority: "medium",
          assigneeAgentId: input.assigneeAgentId ?? null,
          assigneeUserId: input.assigneeUserId ?? null,
          issueNumber: input.issueNumber,
          identifier: `${input.prefix}-${input.issueNumber}`,
          visibility: input.visibility ?? "open",
        })
        .returning();
      return row!;
    }

    function makeFailedRun(input: {
      agentId: string;
      errorCode: string;
      error: string;
      status?: "failed" | "interrupted";
    }) {
      const now = new Date();
      return {
        id: randomUUID(),
        agentId: input.agentId,
        status: input.status ?? "failed",
        error: input.error,
        errorCode: input.errorCode,
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "failed" as const,
        startedAt: now,
        createdAt: now,
        finishedAt: now,
        resultJson: {
          executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        },
      };
    }

    // `setup_failed` first waits on the bounded transient_infra_wait lane
    // (APP-7448, transient-infra-wait.test.ts); these cases use a runtime-setup
    // code that routes to the manager at once.
    it("routes N agent-owned issues stranded by one runtime cause to the manager and collapses them into 1 open recovery issue away from Board Inbox", async () => {
      const { companyId, prefix, managerId, engineerId } = await seedCompany({
        withManager: true,
      });
      const sourceIssues = await Promise.all([
        createIssueRow({ companyId, prefix, issueNumber: 1, title: "Ship auth", assigneeAgentId: engineerId }),
        createIssueRow({ companyId, prefix, issueNumber: 2, title: "Fix billing", assigneeAgentId: engineerId }),
        createIssueRow({ companyId, prefix, issueNumber: 3, title: "Update docs", assigneeAgentId: engineerId }),
      ]);

      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
      const recovery = recoveryService(db, { enqueueWakeup });

      for (const issue of sourceIssues) {
        const latest = (await issueService(db).getById(issue.id))!;
        await recovery.escalateStrandedAssignedIssue({
          issue: latest,
          previousStatus: "in_progress",
          latestRun: makeFailedRun({
            agentId: engineerId,
            errorCode: "workspace_provider_failed",
            error: "mkdir /workspace/run: permission denied",
          }),
        });
      }

      // All source tasks stay assigned to the original engineer (no takeover).
      for (const source of sourceIssues) {
        const refreshed = await issueService(db).getById(source.id);
        expect(refreshed).toMatchObject({
          status: "blocked",
          assigneeAgentId: engineerId,
        });
      }

      // Exactly ONE debounced recovery issue exists for the burst, assigned to managerId.
      const recoveryIssues = await db
        .select()
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            eq(issues.originKind, "stranded_issue_recovery"),
          ),
        );
      expect(recoveryIssues).toHaveLength(1);
      const [recoveryIssue] = recoveryIssues;
      expect(recoveryIssue).toMatchObject({
        assigneeAgentId: managerId,
        assigneeUserId: null,
        status: "todo",
        originId: "runtime_outage:runtime_setup",
      });
      for (const source of sourceIssues) {
        expect(recoveryIssue!.description).toContain(source.identifier!);
        expect(recoveryIssue!.description).toContain(source.id);
      }

      // All N recovery actions are agent-owned and point to that single recovery issue.
      const actions = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.companyId, companyId));
      expect(actions).toHaveLength(3);
      for (const action of actions) {
        expect(action).toMatchObject({
          kind: "stranded_assigned_issue",
          status: "active",
          ownerType: "agent",
          ownerAgentId: managerId,
          ownerUserId: null,
          previousOwnerAgentId: engineerId,
          returnOwnerAgentId: engineerId,
          recoveryIssueId: recoveryIssue!.id,
          evidence: expect.objectContaining({
            routingPolicy: STRANDED_RUNTIME_RECOVERY_POLICY,
            runtimeOutageGroup: "runtime_setup",
            runtimeRecoveryOwnerRoutedVia: "assignee_manager",
            recoveryIssueId: recoveryIssue!.id,
          }),
          wakePolicy: expect.objectContaining({
            type: STRANDED_RUNTIME_RECOVERY_WAKE_POLICY_TYPE,
            recoveryIssueId: recoveryIssue!.id,
            preservesSourceAssignee: true,
          }),
        });
      }

      // Manager is woken ONCE on the recovery issue (not N times, and not on source tasks).
      expect(enqueueWakeup).toHaveBeenCalledTimes(1);
      expect(enqueueWakeup).toHaveBeenCalledWith(
        managerId,
        expect.objectContaining({
          reason: STRANDED_RUNTIME_RECOVERY_WAKE_REASON,
          payload: expect.objectContaining({
            issueId: recoveryIssue!.id,
            recoveryIssueId: recoveryIssue!.id,
            runtimeOutageGroup: "runtime_setup",
          }),
        }),
      );

      // Board Inbox (/attention) gets ZERO recovery_action cards for this burst.
      const attention = await attentionService(db).list(companyId, {
        userId: "board-user-1",
      });
      expect(attention.items.filter((item) => item.sourceKind === "recovery_action")).toHaveLength(0);
    });

    it("opens a fresh recovery issue after the prior one closes and keeps distinct runtime causes separate", async () => {
      const { companyId, prefix, managerId, engineerId } = await seedCompany({
        withManager: true,
      });
      const [firstSetup, secondSetup, diskFull] = await Promise.all([
        createIssueRow({ companyId, prefix, issueNumber: 1, title: "Setup task 1", assigneeAgentId: engineerId }),
        createIssueRow({ companyId, prefix, issueNumber: 2, title: "Setup task 2", assigneeAgentId: engineerId }),
        createIssueRow({ companyId, prefix, issueNumber: 3, title: "Disk task", assigneeAgentId: engineerId }),
      ]);
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
      const recovery = recoveryService(db, { enqueueWakeup });

      await recovery.escalateStrandedAssignedIssue({
        issue: (await issueService(db).getById(firstSetup.id))!,
        previousStatus: "in_progress",
        latestRun: makeFailedRun({
          agentId: engineerId,
          errorCode: "workspace_provider_failed",
          error: "workspace prepare failed",
        }),
      });
      await recovery.escalateStrandedAssignedIssue({
        issue: (await issueService(db).getById(diskFull.id))!,
        previousStatus: "in_progress",
        latestRun: makeFailedRun({
          agentId: engineerId,
          errorCode: "sandbox_disk_full",
          error: "sandbox_disk_full: no space left on device",
        }),
      });

      const initialRecoveryIssues = await db
        .select()
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            eq(issues.originKind, "stranded_issue_recovery"),
          ),
        );
      expect(initialRecoveryIssues).toHaveLength(2);
      const setupRecoveryIssue = initialRecoveryIssues.find(
        (row) => row.originId === "runtime_outage:runtime_setup",
      )!;
      expect(setupRecoveryIssue.assigneeAgentId).toBe(managerId);
      expect(
        initialRecoveryIssues.some((row) => row.originId === "runtime_outage:disk_full"),
      ).toBe(true);
      expect(enqueueWakeup).toHaveBeenCalledTimes(2);

      // Once the owner closes the setup recovery issue, a new outage opens a fresh one.
      await db
        .update(issues)
        .set({ status: "done" })
        .where(eq(issues.id, setupRecoveryIssue.id));

      await recovery.escalateStrandedAssignedIssue({
        issue: (await issueService(db).getById(secondSetup.id))!,
        previousStatus: "in_progress",
        latestRun: makeFailedRun({
          agentId: engineerId,
          errorCode: "workspace_provider_failed",
          error: "workspace prepare failed again",
        }),
      });

      const afterCloseIssues = await db
        .select()
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            eq(issues.originKind, "stranded_issue_recovery"),
            eq(issues.originId, "runtime_outage:runtime_setup"),
          ),
        );
      expect(afterCloseIssues).toHaveLength(2);
      expect(afterCloseIssues.filter((row) => row.status === "todo")).toHaveLength(1);
      expect(enqueueWakeup).toHaveBeenCalledTimes(3);
    });

    it("falls back to the company's Platform Reliability agent when the assignee has no reachable manager", async () => {
      const { companyId, prefix, reliabilityId, engineerId } = await seedCompany({
        withManager: true,
        managerStatus: "paused",
        withPlatformReliability: true,
      });
      const source = await createIssueRow({
        companyId,
        prefix,
        issueNumber: 1,
        title: "Build container",
        assigneeAgentId: engineerId,
      });

      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
      await recoveryService(db, { enqueueWakeup }).escalateStrandedAssignedIssue({
        issue: (await issueService(db).getById(source.id))!,
        previousStatus: "in_progress",
        latestRun: makeFailedRun({
          agentId: engineerId,
          errorCode: "workspace_provider_failed",
          error: "ENOSPC: no space left on device, mkdir '/workspace/build'",
        }),
      });

      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, source.id));
      expect(action).toMatchObject({
        ownerType: "agent",
        ownerAgentId: reliabilityId,
        returnOwnerAgentId: engineerId,
        evidence: expect.objectContaining({
          routingPolicy: STRANDED_RUNTIME_RECOVERY_POLICY,
          runtimeOutageGroup: "disk_full",
          runtimeRecoveryOwnerRoutedVia: "platform_reliability",
        }),
      });
      expect(action!.recoveryIssueId).toBeTruthy();

      const [recoveryIssue] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, action!.recoveryIssueId!));
      expect(recoveryIssue).toMatchObject({
        assigneeAgentId: reliabilityId,
        originKind: "stranded_issue_recovery",
        originId: "runtime_outage:disk_full",
      });
      expect(enqueueWakeup).toHaveBeenCalledTimes(1);
      expect(enqueueWakeup).toHaveBeenCalledWith(reliabilityId, expect.anything());
    });

    it("still escalates to board when no manager and no Platform Reliability agent exist", async () => {
      const { companyId, prefix, engineerId } = await seedCompany({
        withManager: false,
        withPlatformReliability: false,
        withUnrelatedExecutive: true,
      });
      const source = await createIssueRow({
        companyId,
        prefix,
        issueNumber: 1,
        title: "Solo agent task",
        assigneeAgentId: engineerId,
      });

      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
      await recoveryService(db, { enqueueWakeup }).escalateStrandedAssignedIssue({
        issue: (await issueService(db).getById(source.id))!,
        previousStatus: "in_progress",
        latestRun: makeFailedRun({
          agentId: engineerId,
          errorCode: "process_lost",
          error: "Process lost -- server may have restarted",
        }),
      });

      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, source.id));
      expect(action).toMatchObject({
        ownerType: "board",
        ownerAgentId: null,
        recoveryIssueId: null,
        returnOwnerAgentId: engineerId,
        cause: "process_lost",
        evidence: expect.objectContaining({
          routingPolicy: "board_escalation_no_takeover_v1",
        }),
        wakePolicy: expect.objectContaining({
          type: "board_escalation",
          preservesSourceAssignee: true,
        }),
      });
      expect(enqueueWakeup).not.toHaveBeenCalled();

      const recoveryIssues = await db
        .select()
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            eq(issues.originKind, "stranded_issue_recovery"),
          ),
        );
      expect(recoveryIssues).toHaveLength(0);
    });

    it("does not leak a private source task title into the company-wide runtime recovery issue", async () => {
      const { companyId, prefix, managerId, engineerId } = await seedCompany({
        withManager: true,
      });
      const secretTitle = "Top secret customer acquisition plan";
      const source = await createIssueRow({
        companyId,
        prefix,
        issueNumber: 1,
        title: secretTitle,
        assigneeAgentId: engineerId,
        visibility: "private",
      });

      await recoveryService(db, {
        enqueueWakeup: vi.fn(async () => ({ id: randomUUID() }) as never),
      }).escalateStrandedAssignedIssue({
        issue: (await issueService(db).getById(source.id))!,
        previousStatus: "in_progress",
        latestRun: makeFailedRun({
          agentId: engineerId,
          errorCode: "process_lost",
          error: "Process lost -- server restarted",
        }),
      });

      const [recoveryIssue] = await db
        .select()
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            eq(issues.originKind, "stranded_issue_recovery"),
          ),
        );
      expect(recoveryIssue?.assigneeAgentId).toBe(managerId);
      expect(recoveryIssue?.description).toContain(source.id);
      expect(recoveryIssue?.description).toContain("[private task]");
      expect(recoveryIssue?.description).not.toContain(secretTitle);
    });

    it("keeps provider_quota (system) and configuration_incomplete (board) unchanged", async () => {
      const { companyId, prefix, engineerId } = await seedCompany({
        withManager: true,
        withPlatformReliability: true,
      });
      const quotaIssue = await createIssueRow({
        companyId,
        prefix,
        issueNumber: 1,
        title: "Quota task",
        assigneeAgentId: engineerId,
      });
      const configIssue = await createIssueRow({
        companyId,
        prefix,
        issueNumber: 2,
        title: "Config task",
        assigneeAgentId: engineerId,
      });
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
      const recovery = recoveryService(db, { enqueueWakeup });

      const quotaRun = makeFailedRun({
        agentId: engineerId,
        errorCode: "provider_quota",
        error: "Provider quota exceeded",
      });
      await db.insert(heartbeatRuns).values({
        id: quotaRun.id,
        companyId,
        agentId: engineerId,
        status: quotaRun.status,
        errorCode: quotaRun.errorCode,
        error: quotaRun.error,
        contextSnapshot: { issueId: quotaIssue.id },
        createdAt: quotaRun.createdAt,
        startedAt: quotaRun.startedAt,
        finishedAt: quotaRun.finishedAt,
      });

      await recovery.escalateStrandedAssignedIssue({
        issue: (await issueService(db).getById(quotaIssue.id))!,
        previousStatus: "in_progress",
        latestRun: quotaRun,
      });
      await recovery.escalateStrandedAssignedIssue({
        issue: (await issueService(db).getById(configIssue.id))!,
        previousStatus: "in_progress",
        recoveryCause: "configuration_incomplete",
        latestRun: makeFailedRun({
          agentId: engineerId,
          errorCode: "configuration_incomplete",
          error: "Missing API secret",
        }),
      });

      const [quotaAction] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, quotaIssue.id));
      expect(quotaAction).toMatchObject({
        ownerType: "system",
        ownerAgentId: null,
        recoveryIssueId: null,
        cause: "provider_quota",
        wakePolicy: expect.objectContaining({ type: "monitor_only" }),
      });

      const [configAction] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, configIssue.id));
      expect(configAction).toMatchObject({
        kind: "configuration_validation",
        ownerType: "board",
        ownerAgentId: null,
        recoveryIssueId: null,
        cause: "configuration_incomplete",
      });
      expect(enqueueWakeup).not.toHaveBeenCalled();
    });

    describe("auto-clear in reconcileActiveRecoveryActions", () => {
      const enqueueWakeup = vi.fn(async () => {
        throw new Error("Unexpected recovery wake");
      });
      const createdAt = new Date(Date.now() - 60 * 60_000);

      async function seedStaleAction(
        overrides: Partial<typeof issueRecoveryActions.$inferInsert> = {},
      ) {
        const { companyId, prefix, managerId, engineerId } = await seedCompany({
          withManager: true,
        });
        const issue = await createIssueRow({
          companyId,
          prefix,
          issueNumber: 1,
          title: "Stale source task",
          assigneeAgentId: engineerId,
          status: "blocked",
        });
        const [action] = await db
          .insert(issueRecoveryActions)
          .values({
            companyId,
            sourceIssueId: issue.id,
            kind: "stranded_assigned_issue",
            ownerType: "board",
            previousOwnerAgentId: engineerId,
            returnOwnerAgentId: engineerId,
            cause: "stranded_assigned_issue",
            fingerprint: `source_scoped_recovery:${companyId}:${issue.id}:stranded_assigned_issue`,
            evidence: { routingPolicy: "board_escalation_no_takeover_v1" },
            nextAction: "Press Retry to start it again from the saved work.",
            wakePolicy: {
              type: "board_escalation",
              reason: "stranded_assigned_issue",
              preservesSourceAssignee: true,
            },
            createdAt,
            updatedAt: createdAt,
            ...overrides,
          })
          .returning();
        return { companyId, managerId, engineerId, issue, action: action! };
      }

      async function seedRun(
        f: Awaited<ReturnType<typeof seedStaleAction>>,
        status: string,
        at: Date,
      ) {
        const [row] = await db
          .insert(heartbeatRuns)
          .values({
            companyId: f.companyId,
            agentId: f.engineerId,
            status,
            contextSnapshot: { issueId: f.issue.id },
            createdAt: at,
            startedAt: at,
            finishedAt: status === "running" ? null : at,
          })
          .returning();
        return row!;
      }

      async function readAction(id: string) {
        const [row] = await db
          .select()
          .from(issueRecoveryActions)
          .where(eq(issueRecoveryActions.id, id));
        return row!;
      }

      const reconcile = (companyId: string) =>
        recoveryService(db, { enqueueWakeup }).reconcileActiveRecoveryActions({ companyId });

      it("resolves a board-owned stranded action once a run started after it succeeds", async () => {
        const f = await seedStaleAction();
        await seedRun(f, "succeeded", new Date(createdAt.getTime() - 60_000));
        await seedRun(f, "failed", new Date(createdAt.getTime() + 30_000));
        expect((await reconcile(f.companyId)).resolved).toBe(0);
        expect(await readAction(f.action.id)).toMatchObject({ status: "active" });

        const succeeded = await seedRun(f, "succeeded", new Date(createdAt.getTime() + 120_000));
        expect((await reconcile(f.companyId)).resolved).toBe(1);
        expect(await readAction(f.action.id)).toMatchObject({
          status: "resolved",
          outcome: "restored",
          resolutionNote: `source_run_succeeded:${succeeded.id}`,
        });
      });

      it("resolves a board-owned stranded action while a run started after it is running", async () => {
        const f = await seedStaleAction();
        await seedRun(f, "running", new Date(createdAt.getTime() + 60_000));
        expect((await reconcile(f.companyId)).resolved).toBe(1);
        expect(await readAction(f.action.id)).toMatchObject({
          status: "resolved",
          outcome: "restored",
        });
      });

      it("resolves a board-owned stranded action once the source issue leaves blocked", async () => {
        const f = await seedStaleAction();
        expect((await reconcile(f.companyId)).resolved).toBe(0);

        await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issue.id));
        expect((await reconcile(f.companyId)).resolved).toBe(1);
        expect(await readAction(f.action.id)).toMatchObject({
          status: "resolved",
          outcome: "restored",
          resolutionNote: "source_unblocked:todo",
        });
      });

      it("clears pre-deploy stale board rows (including legacy null wakePolicy) on first reconcile", async () => {
        const currentShape = await seedStaleAction();
        const legacyNullWakePolicy = await seedStaleAction({
          wakePolicy: null,
          evidence: { routingPolicy: "board_escalation_no_takeover_v1" },
        });
        await seedRun(currentShape, "succeeded", new Date(createdAt.getTime() + 60_000));
        await db
          .update(issues)
          .set({ status: "in_progress" })
          .where(eq(issues.id, legacyNullWakePolicy.issue.id));

        expect((await reconcile(currentShape.companyId)).resolved).toBe(1);
        expect((await reconcile(legacyNullWakePolicy.companyId)).resolved).toBe(1);
        expect(await readAction(currentShape.action.id)).toMatchObject({ status: "resolved" });
        expect(await readAction(legacyNullWakePolicy.action.id)).toMatchObject({
          status: "resolved",
          resolutionNote: "source_unblocked:in_progress",
        });
      });

      it("auto-clears agent-routed runtime recovery actions on source recovery", async () => {
        const f = await seedStaleAction({
          ownerType: "agent",
          wakePolicy: {
            type: STRANDED_RUNTIME_RECOVERY_WAKE_POLICY_TYPE,
            reason: "process_lost",
            runtimeOutageGroup: "runtime_process_lost",
            preservesSourceAssignee: true,
          },
          evidence: { routingPolicy: STRANDED_RUNTIME_RECOVERY_POLICY },
        });
        expect((await reconcile(f.companyId)).resolved).toBe(0);

        const succeeded = await seedRun(f, "succeeded", new Date(createdAt.getTime() + 60_000));
        expect((await reconcile(f.companyId)).resolved).toBe(1);
        expect(await readAction(f.action.id)).toMatchObject({
          status: "resolved",
          outcome: "restored",
          resolutionNote: `source_run_succeeded:${succeeded.id}`,
        });
      });

      it("leaves provider_quota, configuration_incomplete, and remote_workspace_restore_failed unchanged", async () => {
        const quota = await seedStaleAction({
          ownerType: "system",
          cause: "provider_quota",
          wakePolicy: { type: "monitor_only", reason: "provider_quota" },
          evidence: {},
        });
        const config = await seedStaleAction({
          kind: "configuration_validation",
          cause: "configuration_incomplete",
        });
        const restore = await seedStaleAction({
          cause: "remote_workspace_restore_failed",
          wakePolicy: null,
          evidence: {},
        });

        for (const f of [quota, config, restore]) {
          await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issue.id));
          await seedRun(f, "succeeded", new Date(createdAt.getTime() + 60_000));
          expect((await reconcile(f.companyId)).resolved).toBe(0);
          expect(await readAction(f.action.id)).toMatchObject({ status: "active" });
        }
      });
    });
  },
);

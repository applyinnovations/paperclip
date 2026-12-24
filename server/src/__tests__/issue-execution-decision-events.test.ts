import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  createDb,
  externalObjectMentions,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueExecutionDecisions,
  issueWorkProducts,
  issues,
  pluginEntities,
  plugins,
} from "@paperclipai/db";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { setPluginEventBus } from "../services/activity-log.js";
import { assertAgentExecutionPolicyStagesSatisfied } from "../services/issue-execution-policy-guards.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { heartbeatService } from "../services/heartbeat.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import type { PluginEventBus } from "../services/plugin-event-bus.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres execution decision event tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const REVIEWED_SHA = "0123456789abcdef0123456789abcdef01234567";
const EVENT_TYPE = "issue.execution_decision.recorded";

describeEmbeddedPostgres("issue.execution_decision.recorded", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const emitted: PluginEvent[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-execution-decision-events-");
    db = createDb(tempDb.connectionString);
    setPluginEventBus({
      emit: vi.fn(async (event: PluginEvent) => {
        emitted.push(event);
        return { errors: [] };
      }),
    } as unknown as PluginEventBus);
  }, 30_000);

  afterEach(async () => {
    emitted.length = 0;
    // Stage decisions wake the next participant in the background; let those
    // runs settle before deleting the rows they write.
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    await db.delete(issueExecutionDecisions);
    await db.delete(issueComments);
    await db.delete(pluginEntities);
    await db.delete(plugins);
    await db.delete(heartbeatRunEvents);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(companyMemberships);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany(prefix: string) {
    const companyId = randomUUID();
    const implementerAgentId = randomUUID();
    const reviewerAgentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `${prefix} Company`,
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([implementerAgentId, reviewerAgentId].map((id, index) => ({
      id,
      companyId,
      name: `${prefix} ${index === 0 ? "Implementer" : "Reviewer"}`,
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    })));
    return { companyId, implementerAgentId, reviewerAgentId };
  }

  /** An in_review issue whose single review stage is pending on the reviewer agent. */
  async function seedPendingReview(input: {
    companyId: string;
    implementerAgentId: string;
    reviewerAgentId: string;
    identifier: string;
    requireReviewedSha?: boolean;
    approvalUserId?: string;
    description?: string;
  }) {
    const issueId = randomUUID();
    const stageId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: input.companyId,
      identifier: input.identifier,
      title: input.identifier,
      ...(input.description ? { description: input.description } : {}),
      status: "in_review",
      priority: "medium",
      assigneeAgentId: input.reviewerAgentId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: input.reviewerAgentId }],
          ...(input.requireReviewedSha ? { requireReviewedSha: true } : {}),
        }, ...(input.approvalUserId ? [{
          id: randomUUID(),
          type: "approval" as const,
          approvalsNeeded: 1 as const,
          participants: [{ id: randomUUID(), type: "user" as const, userId: input.approvalUserId }],
        }] : [])],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: input.reviewerAgentId },
        returnAssignee: { type: "agent", agentId: input.implementerAgentId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });
    return { issueId, stageId };
  }

  async function seedRun(companyId: string, agentId: string, issueId: string) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "running",
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
    });
    return runId;
  }

  function app(actor: Record<string, unknown>) {
    const testApp = express();
    testApp.use(express.json());
    testApp.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    testApp.use("/api", issueRoutes(db, {} as any));
    testApp.use(errorHandler);
    return testApp;
  }

  function agentActor(companyId: string, agentId: string, runId: string) {
    return { type: "agent", source: "agent_key", companyId, agentId, runId };
  }

  function decisionEvents() {
    return emitted.filter((event) => event.eventType === EVENT_TYPE);
  }

  async function waitForDecisionEvents(count: number) {
    await vi.waitFor(() => expect(decisionEvents()).toHaveLength(count));
    return decisionEvents();
  }

  it("emits the event with the reviewed SHA when a reviewer approves the stage", async () => {
    const seeded = await seedCompany("XDA");
    const { issueId, stageId } = await seedPendingReview({ ...seeded, identifier: "XDA-1" });
    const runId = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);
    const body = `Looks good.\n\nReviewed-SHA: ${REVIEWED_SHA}`;

    const res = await request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, runId)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "done", comment: body });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const [row] = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
    expect(row).toBeTruthy();
    const [event] = await waitForDecisionEvents(1);
    expect(event).toMatchObject({
      eventType: EVENT_TYPE,
      companyId: seeded.companyId,
      entityType: "issue",
      entityId: issueId,
      actorType: "agent",
      actorId: seeded.reviewerAgentId,
    });
    expect(event!.payload).toMatchObject({
      issueId,
      issueIdentifier: "XDA-1",
      decisionId: row!.id,
      stageId,
      stageType: "review",
      outcome: "approved",
      actorAgentId: seeded.reviewerAgentId,
      actorUserId: null,
      reviewedSha: REVIEWED_SHA,
      createdAt: row!.createdAt.toISOString(),
    });
    expect(event!.payload).not.toHaveProperty("body");

    const services = buildHostServices(db, "plugin-record-id", "test.execution-decisions", {
      forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }),
    } as any);
    // The SDK read returns the same fields as the event, plus the body.
    await expect(services.issues.listExecutionDecisions({ issueId, companyId: seeded.companyId })).resolves.toEqual([{
      issueId,
      issueIdentifier: "XDA-1",
      decisionId: row!.id,
      stageId,
      stageType: "review",
      outcome: "approved",
      actorAgentId: seeded.reviewerAgentId,
      actorUserId: null,
      reviewedSha: REVIEWED_SHA,
      reviewedShas: [REVIEWED_SHA],
      reviewedShaSource: "body",
      reviewedShaAttestedAt: null,
      createdAt: row!.createdAt.toISOString(),
      body,
    }]);
  });

  it("lists every Reviewed-SHA line when one decision approves PRs in several repositories", async () => {
    const seeded = await seedCompany("XDM");
    const { issueId } = await seedPendingReview({ ...seeded, identifier: "XDM-1" });
    const runId = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);
    const other = "fedcba9876543210fedcba9876543210fedcba98";
    const body = `Both PRs look good.\n\nReviewed-SHA: ${other}\nReviewed-SHA: ${REVIEWED_SHA}`;

    const res = await request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, runId)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "done", comment: body });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const [event] = await waitForDecisionEvents(1);
    expect(event!.payload).toMatchObject({ reviewedSha: REVIEWED_SHA, reviewedShas: [other, REVIEWED_SHA], reviewedShaSource: "body" });
    const services = buildHostServices(db, "plugin-record-id", "test.execution-decisions", {
      forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }),
    } as any);
    const [decision] = await services.issues.listExecutionDecisions({ issueId, companyId: seeded.companyId });
    expect(decision).toMatchObject({ reviewedSha: REVIEWED_SHA, reviewedShas: [other, REVIEWED_SHA] });
  });

  describe("review stage with requireReviewedSha", () => {
    it.each([
      { name: "decision approve without the line", via: "patch", send: { decision: "approve", comment: "LGTM" }, ok: false },
      { name: "status done without the line", via: "patch", send: { status: "done", comment: "LGTM" }, ok: false },
      { name: "decision approve with the comment omitted", via: "patch", send: { decision: "approve" }, ok: false },
      { name: "status done with the comment omitted", via: "patch", send: { status: "done" }, ok: false },
      { name: "decision approve with an invalid line", via: "patch", send: { decision: "approve", comment: "LGTM\nReviewed-SHA: abc123" }, ok: false },
      { name: "approving review comment without the line", via: "comment", send: { body: "## Review: APPROVED" }, ok: false },
      { name: "decision approve with a valid line", via: "patch", send: { decision: "approve", comment: `LGTM\n\nReviewed-SHA: ${REVIEWED_SHA}` }, ok: true },
      { name: "status done with a valid line", via: "patch", send: { status: "done", comment: `LGTM\nReviewed-SHA: ${REVIEWED_SHA}` }, ok: true },
      { name: "approving review comment with a valid line", via: "comment", send: { body: `## Review: APPROVED\n\nReviewed-SHA: ${REVIEWED_SHA}` }, ok: true },
    ])("PR-linked issue: $name → recorded: $ok", async ({ via, send, ok }) => {
      const seeded = await seedCompany("XRS");
      const { issueId, stageId } = await seedPendingReview({ ...seeded, identifier: "XRS-1", requireReviewedSha: true });
      await db.insert(issueWorkProducts).values({
        companyId: seeded.companyId,
        issueId,
        type: "pull_request",
        provider: "github",
        title: "example/repo#41",
        url: "https://github.com/example/repo/pull/41",
        status: "open",
      });
      const runId = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);
      const client = request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, runId)));
      const res = via === "patch"
        ? await client.patch(`/api/issues/${issueId}`).send(send)
        : await client.post(`/api/issues/${issueId}/comments`).send(send);

      const rows = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      if (ok) {
        expect(res.status, JSON.stringify(res.body)).toBe(via === "patch" ? 200 : 201);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ stageId, outcome: "approved" });
        const [event] = await waitForDecisionEvents(1);
        expect(event!.payload).toMatchObject({ stageId, outcome: "approved", reviewedSha: REVIEWED_SHA });
        return;
      }
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.details).toMatchObject({ code: "reviewed_sha_required", stageId, stageType: "review" });
      expect(res.body.error).toContain("Reviewed-SHA: <sha>");
      expect(rows).toHaveLength(0);
      expect(issue).toMatchObject({ status: "in_review", assigneeAgentId: seeded.reviewerAgentId });
      expect(issue!.executionState).toMatchObject({ status: "pending", currentStageId: stageId });
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      expect(comments).toHaveLength(0);
      expect(decisionEvents()).toHaveLength(0);
    });

    describe("issue with no linked PR (APP-2025)", () => {
      const PR_URL = "https://github.com/example/repo/pull/42";

      it.each([
        { name: "decision approve", via: "patch", send: { decision: "approve", comment: "RFC reads well." } },
        { name: "status done", via: "patch", send: { status: "done", comment: "Design doc approved." } },
        { name: "approving review comment", via: "comment", send: { body: "## Review: APPROVED\n\nOps runbook checked." } },
      ])("$name without Reviewed-SHA or Reviewed-Target completes the stage", async ({ via, send }) => {
        const seeded = await seedCompany("XAW");
        const { issueId, stageId } = await seedPendingReview({
          ...seeded,
          identifier: "XAW-1",
          requireReviewedSha: true,
          description: "Write up the RFC for the new scheduler.",
        });
        await db.insert(issueComments).values({
          companyId: seeded.companyId,
          issueId,
          authorAgentId: seeded.implementerAgentId,
          body: "Draft is in the plan document; see https://github.com/example/repo/issues/9 for background.",
        });
        const runId = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);
        const client = request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, runId)));
        const res = via === "patch"
          ? await client.patch(`/api/issues/${issueId}`).send(send)
          : await client.post(`/api/issues/${issueId}/comments`).send(send);
        expect(res.status, JSON.stringify(res.body)).toBe(via === "patch" ? 200 : 201);

        const rows = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ stageId, outcome: "approved" });
        const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(issue!.executionState).toMatchObject({ status: "completed" });
        const [event] = await waitForDecisionEvents(1);
        expect(event!.payload).toMatchObject({ stageId, outcome: "approved", reviewedSha: null });
      });

      // APP-2388: APP-2363 got 422 reviewed_sha_required in production. It had no
      // PR work product and no PR URL; its text named other PRs only as short
      // `owner/repo#N` refs, and it carried GitHub issue (not pull request)
      // mentions and plugin entities. None of these link a PR to the issue.
      it("status done completes the stage when the issue names PRs only as short owner/repo#N refs (APP-2388)", async () => {
        const seeded = await seedCompany("XSR");
        const { issueId, stageId } = await seedPendingReview({
          ...seeded,
          identifier: "XSR-1",
          requireReviewedSha: true,
          description: "Decide the rollout order; context in deployments#778 and acme/widgets#236.",
        });
        await db.insert(issueComments).values([
          {
            companyId: seeded.companyId,
            issueId,
            authorAgentId: seeded.implementerAgentId,
            body: "Recommendation: land paperclip#236 first, then deployments#778 (see #12 and GH-5).",
          },
          {
            companyId: seeded.companyId,
            issueId,
            authorAgentId: seeded.implementerAgentId,
            body: "Background: https://github.com/acme/widgets/issues/236",
          },
        ]);
        await db.insert(externalObjectMentions).values({
          companyId: seeded.companyId,
          sourceIssueId: issueId,
          sourceKind: "comment",
          providerKey: "github",
          objectType: "issue",
          sanitizedDisplayUrl: "https://github.com/acme/widgets/issues/236",
        });
        const pluginId = randomUUID();
        await db.insert(plugins).values({
          id: pluginId,
          pluginKey: `github-${pluginId}`,
          packageName: "paperclip-plugin-github",
          version: "1.0.0",
          manifestJson: {} as never,
          status: "ready",
        });
        await db.insert(pluginEntities).values({
          pluginId,
          companyId: seeded.companyId,
          entityType: "github_issue",
          scopeKind: "issue",
          scopeId: issueId,
          externalId: "acme/widgets#issues/236",
          title: "acme/widgets#236",
        });
        const runId = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);
        const res = await request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, runId)))
          .patch(`/api/issues/${issueId}`)
          .send({ status: "done", comment: "Approved. Order: paperclip#236 then deployments#778." });
        expect(res.status, JSON.stringify(res.body)).toBe(200);

        const rows = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ stageId, outcome: "approved" });
        const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(issue!.executionState).toMatchObject({ status: "completed" });
      });

      it.each([
        { name: "a PR URL in the title", linkedBy: "title" },
        { name: "a PR URL in the description", linkedBy: "description" },
        { name: "a PR URL in an earlier comment", linkedBy: "comment" },
        { name: "a PR URL in the approval comment itself", linkedBy: "approval" },
        { name: "a pull_request external object mention", linkedBy: "mention" },
        { name: "an issue-scoped plugin pull request entity", linkedBy: "plugin_entity" },
        { name: "a PR URL added to the title in the approval request", linkedBy: "patched_title" },
        { name: "a PR URL added to the description in the approval request", linkedBy: "patched_description" },
        { name: "a PR URL in the title removed in the approval request", linkedBy: "title", patch: { title: "Scheduler RFC" } },
        { name: "a PR URL in the description removed in the approval request", linkedBy: "description", patch: { description: "Scheduler RFC" } },
      ] as Array<{ name: string; linkedBy: string; patch?: Record<string, string> }>)("is treated as PR-backed (fail closed) with $name", async ({ linkedBy, patch }) => {
        const seeded = await seedCompany("XFC");
        const { issueId, stageId } = await seedPendingReview({
          ...seeded,
          identifier: "XFC-1",
          requireReviewedSha: true,
          ...(linkedBy === "description" ? { description: `Implemented in ${PR_URL}` } : {}),
        });
        if (linkedBy === "title") {
          await db.update(issues).set({ title: `Follow up on ${PR_URL}` }).where(eq(issues.id, issueId));
        }
        if (linkedBy === "comment") {
          await db.insert(issueComments).values({
            companyId: seeded.companyId,
            issueId,
            authorAgentId: seeded.implementerAgentId,
            body: `PR is up: ${PR_URL}`,
          });
        }
        if (linkedBy === "mention") {
          await db.insert(externalObjectMentions).values({
            companyId: seeded.companyId,
            sourceIssueId: issueId,
            sourceKind: "document",
            providerKey: "github",
            objectType: "pull_request",
          });
        }
        if (linkedBy === "plugin_entity") {
          const pluginId = randomUUID();
          await db.insert(plugins).values({
            id: pluginId,
            pluginKey: `github-${pluginId}`,
            packageName: "paperclip-plugin-github",
            version: "1.0.0",
            manifestJson: {} as never,
            status: "ready",
          });
          await db.insert(pluginEntities).values({
            pluginId,
            companyId: seeded.companyId,
            entityType: "github_pull_request",
            scopeKind: "issue",
            scopeId: issueId,
            externalId: "example/repo#42",
          });
        }
        const runId = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);
        const comment = linkedBy === "approval" ? `LGTM, see ${PR_URL}` : "LGTM";
        const res = await request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, runId)))
          .patch(`/api/issues/${issueId}`)
          .send({
            ...(linkedBy === "patched_title" ? { title: `Ship ${PR_URL}` } : {}),
            ...(linkedBy === "patched_description" ? { description: `Implemented in ${PR_URL}` } : {}),
            ...patch,
            decision: "approve",
            comment,
          });

        expect(res.status, JSON.stringify(res.body)).toBe(422);
        expect(res.body.details).toMatchObject({ code: "reviewed_sha_required", stageId, stageType: "review" });
        expect(res.body.error).toContain("Reviewed-SHA: <sha>");
        const rows = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
        expect(rows).toHaveLength(0);
        const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(issue!.executionState).toMatchObject({ status: "pending", currentStageId: stageId });
        if (linkedBy === "patched_title") expect(issue!.title).not.toContain(PR_URL);
        if (linkedBy === "patched_description") expect(issue!.description ?? "").not.toContain(PR_URL);
      });
    });

    describe("Reviewed-Target: no-pr attestation", () => {
      const PR_URL = "https://github.com/example/repo/pull/42";
      const NO_PR_BODY = "RFC reviewed; there is nothing to merge.\n\nReviewed-Target: no-pr";

      it.each([
        { name: "decision approve", via: "patch", send: { decision: "approve", comment: NO_PR_BODY } },
        { name: "status done", via: "patch", send: { status: "done", comment: NO_PR_BODY } },
        { name: "approving review comment", via: "comment", send: { body: `## Review: APPROVED\n\n${NO_PR_BODY}` } },
      ])("$name on an issue with no linked PR completes the stage", async ({ via, send }) => {
        const seeded = await seedCompany("XNP");
        const { issueId, stageId } = await seedPendingReview({
          ...seeded,
          identifier: "XNP-1",
          requireReviewedSha: true,
          description: "Write up the RFC for the new scheduler.",
        });
        const runId = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);
        const client = request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, runId)));
        const res = via === "patch"
          ? await client.patch(`/api/issues/${issueId}`).send(send)
          : await client.post(`/api/issues/${issueId}/comments`).send(send);
        expect(res.status, JSON.stringify(res.body)).toBe(via === "patch" ? 200 : 201);

        const rows = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ stageId, outcome: "approved" });
        const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(issue!.executionState).toMatchObject({ status: "completed" });
        const [event] = await waitForDecisionEvents(1);
        expect(event!.payload).toMatchObject({ stageId, outcome: "approved", reviewedSha: null });
      });

      it.each([
        { name: "a pull_request work product", linkedBy: "work_product" },
        { name: "a PR URL in the description", linkedBy: "description" },
        { name: "a PR URL in an earlier comment", linkedBy: "comment" },
        { name: "a PR URL in the approval comment itself", linkedBy: "approval" },
        { name: "a mixed-case PR URL in the description", linkedBy: "description", text: "https://GitHub.com/example/repo/pull/42" },
        { name: "a mixed-case PR URL in an earlier comment", linkedBy: "comment", text: "HTTP://WWW.GITHUB.COM/example/repo/PULL/42" },
        { name: "a schemeless PR link in an earlier comment", linkedBy: "comment", text: "github.com/example/repo/pull/42" },
      ])("is rejected on an issue with $name", async ({ linkedBy, text = PR_URL }) => {
        const seeded = await seedCompany("XNL");
        const { issueId, stageId } = await seedPendingReview({
          ...seeded,
          identifier: "XNL-1",
          requireReviewedSha: true,
          ...(linkedBy === "description" ? { description: `Implemented in ${text}` } : {}),
        });
        if (linkedBy === "work_product") {
          await db.insert(issueWorkProducts).values({
            companyId: seeded.companyId,
            issueId,
            type: "pull_request",
            provider: "github",
            title: "example/repo#42",
            url: PR_URL,
            status: "open",
          });
        }
        if (linkedBy === "comment") {
          await db.insert(issueComments).values({
            companyId: seeded.companyId,
            issueId,
            authorAgentId: seeded.implementerAgentId,
            body: `PR is up: ${text}`,
          });
        }
        const runId = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);
        const comment = linkedBy === "approval" ? `${NO_PR_BODY}\nSee ${PR_URL}` : NO_PR_BODY;
        const res = await request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, runId)))
          .patch(`/api/issues/${issueId}`)
          .send({ decision: "approve", comment });

        expect(res.status, JSON.stringify(res.body)).toBe(422);
        expect(res.body.details).toMatchObject({
          code: "reviewed_sha_required",
          reason: "reviewed_target_no_pr_has_pull_request",
          stageId,
          stageType: "review",
          linkedPullRequests: [PR_URL],
        });
        expect(res.body.error).toContain("Reviewed-SHA: <sha>");
        const rows = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
        expect(rows).toHaveLength(0);
        const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(issue!.executionState).toMatchObject({ status: "pending", currentStageId: stageId });
      });
    });
  });

  it("emits the event with a null reviewed SHA when a reviewer requests changes", async () => {
    const seeded = await seedCompany("XDC");
    const { issueId, stageId } = await seedPendingReview({ ...seeded, identifier: "XDC-1" });
    const runId = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);

    const res = await request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, runId)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "in_progress", comment: "Please add tests.\nReviewed-SHA: not-a-sha" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const [event] = await waitForDecisionEvents(1);
    expect(event!.payload).toMatchObject({
      issueId,
      issueIdentifier: "XDC-1",
      stageId,
      stageType: "review",
      outcome: "changes_requested",
      actorAgentId: seeded.reviewerAgentId,
      actorUserId: null,
      reviewedSha: null,
    });
  });

  it("emits the event when a review comment auto-approves the stage", async () => {
    const seeded = await seedCompany("XDM");
    const { issueId, stageId } = await seedPendingReview({ ...seeded, identifier: "XDM-1" });
    const runId = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);

    const res = await request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, runId)))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: `## Review: APPROVED\n\nReviewed-SHA: ${REVIEWED_SHA}` });
    expect(res.status, JSON.stringify(res.body)).toBe(201);

    const [event] = await waitForDecisionEvents(1);
    expect(event!.payload).toMatchObject({
      issueId,
      issueIdentifier: "XDM-1",
      stageId,
      outcome: "approved",
      reviewedSha: REVIEWED_SHA,
    });
  });

  it("does not emit the event for a status change without a stage decision", async () => {
    const seeded = await seedCompany("XDN");
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      identifier: "XDN-1",
      title: "No policy",
      status: "todo",
      priority: "medium",
      assigneeAgentId: seeded.implementerAgentId,
    });
    const runId = await seedRun(seeded.companyId, seeded.implementerAgentId, issueId);
    const res = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, runId)))
      .patch(`/api/issues/${issueId}`)
      .send({ priority: "high" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await vi.waitFor(() => expect(emitted.some((event) => event.eventType === "issue.updated")).toBe(true));
    expect(decisionEvents()).toHaveLength(0);
  });

  it("lists decisions oldest first and only within the issue's company", async () => {
    const seeded = await seedCompany("XDL");
    const foreign = await seedCompany("XDF");
    const { issueId, stageId } = await seedPendingReview({ ...seeded, identifier: "XDL-1" });
    const older = new Date("2026-11-01T00:00:00.000Z");
    const newer = new Date("2026-11-02T00:00:00.000Z");
    const [first, second] = [randomUUID(), randomUUID()];
    await db.insert(issueExecutionDecisions).values([
      {
        id: second, companyId: seeded.companyId, issueId, stageId, stageType: "review",
        actorAgentId: seeded.reviewerAgentId, outcome: "approved",
        body: `Reviewed-SHA: ${REVIEWED_SHA}`, createdAt: newer,
      },
      {
        id: first, companyId: seeded.companyId, issueId, stageId, stageType: "review",
        actorUserId: "board-user", outcome: "changes_requested", body: "Needs work", createdAt: older,
      },
    ]);

    const services = buildHostServices(db, "plugin-record-id", "test.execution-decisions", {
      forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }),
    } as any);
    const decisions = await services.issues.listExecutionDecisions({ issueId, companyId: seeded.companyId });
    expect(decisions).toEqual([
      {
        issueId, issueIdentifier: "XDL-1", decisionId: first, stageId, stageType: "review",
        outcome: "changes_requested", actorAgentId: null, actorUserId: "board-user",
        reviewedSha: null, reviewedShas: [], reviewedShaSource: null, reviewedShaAttestedAt: null,
        createdAt: older.toISOString(), body: "Needs work",
      },
      {
        issueId, issueIdentifier: "XDL-1", decisionId: second, stageId, stageType: "review",
        outcome: "approved", actorAgentId: seeded.reviewerAgentId, actorUserId: null,
        reviewedSha: REVIEWED_SHA, reviewedShas: [REVIEWED_SHA], reviewedShaSource: "body", reviewedShaAttestedAt: null,
        createdAt: newer.toISOString(), body: `Reviewed-SHA: ${REVIEWED_SHA}`,
      },
    ]);

    // Another company's plugin invocation cannot read this issue's decisions.
    await expect(services.issues.listExecutionDecisions({ issueId, companyId: foreign.companyId })).resolves.toEqual([]);
    await expect(services.issues.listExecutionDecisions({ issueId: randomUUID(), companyId: seeded.companyId })).resolves.toEqual([]);
  });

  it("rejects agent PATCH status: done when executionState says completed without a recorded approved decision row", async () => {
    const seeded = await seedCompany("XDG");
    const issueId = randomUUID();
    const stageId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      identifier: "XDG-1",
      title: "Completed state with only changes_requested",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: seeded.implementerAgentId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: seeded.reviewerAgentId }],
        }],
      },
      executionState: {
        status: "completed",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: null,
        currentParticipant: null,
        returnAssignee: { type: "agent", agentId: seeded.implementerAgentId },
        completedStageIds: [stageId],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });
    await db.insert(issueExecutionDecisions).values({
      id: randomUUID(),
      companyId: seeded.companyId,
      issueId,
      stageId,
      stageType: "review",
      actorAgentId: seeded.reviewerAgentId,
      outcome: "changes_requested",
      body: "Earlier review requested changes",
    });

    const implRunId = await seedRun(seeded.companyId, seeded.implementerAgentId, issueId);
    const res = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "done" });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error).toContain("Reviewed-SHA");
    expect(res.body.details).toMatchObject({
      code: "unsatisfied_execution_policy_stages",
      unsatisfiedStages: [
        expect.objectContaining({
          stageId,
          approvalsRecorded: 0,
          lastOutcome: "changes_requested",
        }),
      ],
    });

    const [persisted] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(persisted?.status).toBe("in_progress");
  });

  it("records structured request_changes -> resubmit -> approve across a full cycle and lets executor close after approval", async () => {
    const seeded = await seedCompany("XDR");
    const { issueId, stageId } = await seedPendingReview({ ...seeded, identifier: "XDR-1" });
    const reviewerRun1 = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);

    // 1. Reviewer submits structured request_changes decision.
    const changesRes = await request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, reviewerRun1)))
      .patch(`/api/issues/${issueId}`)
      .send({
        decision: "request_changes",
        comment: "Please fix the edge case before merge.",
      });
    expect(changesRes.status, JSON.stringify(changesRes.body)).toBe(200);
    expect(changesRes.body.status).toBe("in_progress");
    expect(changesRes.body.assigneeAgentId).toBe(seeded.implementerAgentId);
    expect(changesRes.body.executionState).toMatchObject({
      status: "changes_requested",
      lastDecisionOutcome: "changes_requested",
      lastDecisionId: expect.any(String),
    });
    const [changesEvent] = await waitForDecisionEvents(1);
    expect(changesEvent!.payload).toMatchObject({
      issueId,
      stageId,
      outcome: "changes_requested",
    });

    // 2. Executor attempts to strip executionPolicy to bypass re-review -> 403.
    const implRunId = await seedRun(seeded.companyId, seeded.implementerAgentId, issueId);
    const stripRes = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: null, status: "done" });
    expect(stripRes.status, JSON.stringify(stripRes.body)).toBe(403);
    expect(stripRes.body.code).toBe("execution_stage_removal_locked");

    // 3. Executor re-submits issue to in_review -> returns to pending on reviewer.
    const resubmitRes = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "in_review", comment: "Fixed edge case; ready for re-review." });
    expect(resubmitRes.status, JSON.stringify(resubmitRes.body)).toBe(200);
    expect(resubmitRes.body.status).toBe("in_review");
    expect(resubmitRes.body.assigneeAgentId).toBe(seeded.reviewerAgentId);
    expect(resubmitRes.body.executionState).toMatchObject({
      status: "pending",
      currentStageId: stageId,
      completionRequested: false,
    });

    // 4. Reviewer submits structured approve decision with Reviewed-SHA.
    const reviewerRun2 = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);
    const approveBody = `Looks great now.\n\nReviewed-SHA: ${REVIEWED_SHA}`;
    const approveRes = await request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, reviewerRun2)))
      .patch(`/api/issues/${issueId}`)
      .send({
        decision: "approve",
        comment: approveBody,
      });
    expect(approveRes.status, JSON.stringify(approveRes.body)).toBe(200);
    expect(approveRes.body.status).toBe("in_progress");
    expect(approveRes.body.assigneeAgentId).toBe(seeded.implementerAgentId);
    expect(approveRes.body.executionState).toMatchObject({
      status: "completed",
      completedStageIds: [stageId],
      lastDecisionOutcome: "approved",
      lastDecisionId: expect.any(String),
    });

    const rows = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(rows).toHaveLength(2);
    const approvedRow = rows.find((row) => row.outcome === "approved");
    expect(approvedRow).toBeTruthy();
    expect(approveRes.body.executionState.lastDecisionId).toBe(approvedRow!.id);

    const events = await waitForDecisionEvents(2);
    expect(events[1]!.payload).toMatchObject({
      issueId,
      issueIdentifier: "XDR-1",
      decisionId: approvedRow!.id,
      stageId,
      stageType: "review",
      outcome: "approved",
      reviewedSha: REVIEWED_SHA,
    });

    // 5. Executor now closes the issue as done -> allowed because approved row exists after changes_requested.
    const implRun2 = await seedRun(seeded.companyId, seeded.implementerAgentId, issueId);
    const closeRes = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRun2)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "done", comment: "Merged and verified." });
    expect(closeRes.status, JSON.stringify(closeRes.body)).toBe(200);
    expect(closeRes.body.status).toBe("done");
  });

  it("rejects previous-cycle approvals after reopen and requires a fresh structured approval in the new cycle", async () => {
    const seeded = await seedCompany("XDO");
    const { issueId, stageId } = await seedPendingReview({ ...seeded, identifier: "XDO-1" });
    const boardActor = {
      type: "board",
      userId: "board-user",
      companyIds: [seeded.companyId],
      source: "local_implicit",
      isInstanceAdmin: true,
    };

    // Cycle 1: Reviewer approves the pending review stage, then executor closes the issue.
    const reviewerRun1 = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);
    const approve1Res = await request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, reviewerRun1)))
      .patch(`/api/issues/${issueId}`)
      .send({
        decision: "approve",
        comment: `Cycle 1 approved.\n\nReviewed-SHA: ${REVIEWED_SHA}`,
      });
    expect(approve1Res.status, JSON.stringify(approve1Res.body)).toBe(200);
    expect(approve1Res.body.executionState).toMatchObject({
      status: "completed",
      completedStageIds: [stageId],
      cycleDecisionIds: [approve1Res.body.executionState.lastDecisionId],
    });
    const cycle1DecisionId = approve1Res.body.executionState.lastDecisionId as string;

    const implRun1 = await seedRun(seeded.companyId, seeded.implementerAgentId, issueId);
    const close1Res = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRun1)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "done", comment: "Cycle 1 delivered." });
    expect(close1Res.status, JSON.stringify(close1Res.body)).toBe(200);
    expect(close1Res.body.status).toBe("done");
    // Cycle 1's runs have ended by the time the issue is reopened; a seeded
    // run left "running" would still hold the issue's live-run lock.
    for (const runId of [reviewerRun1, implRun1]) {
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
    }

    // Reopen the closed issue via board PATCH -> clears executionState while retaining policy & Cycle 1 decision row.
    const reopenRes = await request(app(boardActor))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "todo" });
    expect(reopenRes.status, JSON.stringify(reopenRes.body)).toBe(200);
    expect(reopenRes.body.status).toBe("todo");
    expect(reopenRes.body.executionState).toBeNull();

    const decisionsAfterReopen = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisionsAfterReopen).toHaveLength(1);
    expect(decisionsAfterReopen[0]?.id).toBe(cycle1DecisionId);

    // Agent bypass attempts after reopen must ALL fail against Cycle 1's historical approval.
    const implRun2 = await seedRun(seeded.companyId, seeded.implementerAgentId, issueId);

    const stripOnlyRes = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRun2)))
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: null });
    expect(stripOnlyRes.status, JSON.stringify(stripOnlyRes.body)).toBe(403);
    expect(stripOnlyRes.body.code).toBe("execution_stage_removal_locked");

    const stripAndDoneRes = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRun2)))
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: null, status: "done" });
    expect(stripAndDoneRes.status, JSON.stringify(stripAndDoneRes.body)).toBe(403);
    expect(stripAndDoneRes.body.code).toBe("execution_stage_removal_locked");

    // Even if the agent moves to done directly, the issue routes into a fresh pending review stage (never closes).
    const submitCycle2Res = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRun2)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "done", comment: "Cycle 2 fix ready for review." });
    expect(submitCycle2Res.status, JSON.stringify(submitCycle2Res.body)).toBe(200);
    expect(submitCycle2Res.body.status).toBe("in_review");
    expect(submitCycle2Res.body.assigneeAgentId).toBe(seeded.reviewerAgentId);
    expect(submitCycle2Res.body.executionState).toMatchObject({
      status: "pending",
      currentStageId: stageId,
      completedStageIds: [],
      cycleDecisionIds: [],
      completionRequested: true,
    });

    // While pending in Cycle 2, agent still cannot strip executionPolicy.
    const stripWhilePendingRes = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRun2)))
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: null, status: "done" });
    expect(stripWhilePendingRes.status, JSON.stringify(stripWhilePendingRes.body)).toBe(403);
    expect(stripWhilePendingRes.body.code).toBe("execution_stage_removal_locked");

    // Cycle 2: Reviewer submits a fresh structured approval -> closes issue and records a 2nd approved row.
    const reviewerRun2 = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);
    const approve2Res = await request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, reviewerRun2)))
      .patch(`/api/issues/${issueId}`)
      .send({
        decision: "approve",
        comment: `Cycle 2 approved.\n\nReviewed-SHA: ${REVIEWED_SHA}`,
      });
    expect(approve2Res.status, JSON.stringify(approve2Res.body)).toBe(200);
    expect(approve2Res.body.status).toBe("done");
    expect(approve2Res.body.executionState).toMatchObject({
      status: "completed",
      completedStageIds: [stageId],
      lastDecisionOutcome: "approved",
    });
    const cycle2DecisionId = approve2Res.body.executionState.lastDecisionId as string;
    expect(cycle2DecisionId).not.toBe(cycle1DecisionId);
    expect(approve2Res.body.executionState.cycleDecisionIds).toEqual([cycle2DecisionId]);

    const decisionsAfterCycle2 = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisionsAfterCycle2).toHaveLength(2);

    // Reopening via human comment also resets executionState so Cycle 3 cannot reuse Cycle 2's approval.
    const commentReopenRes = await request(app(boardActor))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "Found one more issue — reopening.", reopen: true });
    expect(commentReopenRes.status, JSON.stringify(commentReopenRes.body)).toBe(201);

    const [afterCommentReopen] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(afterCommentReopen?.status).toBe("todo");
    expect(afterCommentReopen?.executionState).toBeNull();

    const implRun3 = await seedRun(seeded.companyId, seeded.implementerAgentId, issueId);
    const cycle3BypassRes = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRun3)))
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: null, status: "done" });
    expect(cycle3BypassRes.status, JSON.stringify(cycle3BypassRes.body)).toBe(403);
    expect(cycle3BypassRes.body.code).toBe("execution_stage_removal_locked");
  });

  it("requires 2 fresh approvals for approvalsNeeded: 2 after reopen without mixing prior-cycle approvals", async () => {
    const seeded = await seedCompany("XDM2");
    const { issueId, stageId } = await seedPendingReview({ ...seeded, identifier: "XDM2-1" });
    const multiApprovalPolicy = {
      mode: "normal" as const,
      commentRequired: true,
      stages: [{
        id: stageId,
        type: "review" as const,
        approvalsNeeded: 2 as unknown as 1,
        participants: [{ id: randomUUID(), type: "agent" as const, agentId: seeded.reviewerAgentId, userId: null }],
      }],
    };

    // Seed 2 historical Cycle 1 approvals in Postgres.
    const cycle1Ids = [randomUUID(), randomUUID()];
    await db.insert(issueExecutionDecisions).values(
      cycle1Ids.map((id, idx) => ({
        id,
        companyId: seeded.companyId,
        issueId,
        stageId,
        stageType: "review",
        actorAgentId: seeded.reviewerAgentId,
        outcome: "approved",
        body: `Cycle 1 approval #${idx + 1}\n\nReviewed-SHA: ${REVIEWED_SHA}`,
        createdAt: new Date(`2026-11-25T0${idx + 1}:00:00.000Z`),
      })),
    );

    const freshCycle2State = {
      status: "pending" as const,
      currentStageId: stageId,
      currentStageIndex: 0,
      currentStageType: "review" as const,
      currentParticipant: { type: "agent" as const, agentId: seeded.reviewerAgentId, userId: null },
      returnAssignee: { type: "agent" as const, agentId: seeded.implementerAgentId, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
      cycleDecisionIds: [],
    };

    // Reopened issue with null executionState -> 0 approvals recorded.
    await expect(
      assertAgentExecutionPolicyStagesSatisfied(db, {
        companyId: seeded.companyId,
        issueId,
        policy: multiApprovalPolicy,
        executionState: null,
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: {
        code: "unsatisfied_execution_policy_stages",
        unsatisfiedStages: [expect.objectContaining({ stageId, approvalsNeeded: 2, approvalsRecorded: 0 })],
      },
    });

    // 1 fresh pending approval in Cycle 2 does NOT mix with Cycle 1's 2 historical approvals -> 1 < 2 -> 422.
    await expect(
      assertAgentExecutionPolicyStagesSatisfied(db, {
        companyId: seeded.companyId,
        issueId,
        policy: multiApprovalPolicy,
        executionState: freshCycle2State,
        pendingDecision: { stageId, stageType: "review", outcome: "approved" },
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: {
        code: "unsatisfied_execution_policy_stages",
        unsatisfiedStages: [expect.objectContaining({ stageId, approvalsNeeded: 2, approvalsRecorded: 1 })],
      },
    });

    // Persist 1st fresh Cycle 2 approval -> still 1 < 2 without a 2nd Cycle 2 approval.
    const cycle2Id1 = randomUUID();
    await db.insert(issueExecutionDecisions).values({
      id: cycle2Id1,
      companyId: seeded.companyId,
      issueId,
      stageId,
      stageType: "review",
      actorAgentId: seeded.reviewerAgentId,
      outcome: "approved",
      body: `Cycle 2 approval #1\n\nReviewed-SHA: ${REVIEWED_SHA}`,
      createdAt: new Date("2026-11-26T01:00:00.000Z"),
    });
    const oneCycle2ApprovalState = {
      ...freshCycle2State,
      cycleDecisionIds: [cycle2Id1],
    };

    await expect(
      assertAgentExecutionPolicyStagesSatisfied(db, {
        companyId: seeded.companyId,
        issueId,
        policy: multiApprovalPolicy,
        executionState: oneCycle2ApprovalState,
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: {
        code: "unsatisfied_execution_policy_stages",
        unsatisfiedStages: [expect.objectContaining({ stageId, approvalsNeeded: 2, approvalsRecorded: 1 })],
      },
    });

    // 2nd fresh Cycle 2 approval (pending) satisfies approvalsNeeded: 2 -> resolves!
    await expect(
      assertAgentExecutionPolicyStagesSatisfied(db, {
        companyId: seeded.companyId,
        issueId,
        policy: multiApprovalPolicy,
        executionState: oneCycle2ApprovalState,
        pendingDecision: { stageId, stageType: "review", outcome: "approved" },
      }),
    ).resolves.toBeUndefined();
  });

  it("persists only the new SHA review in the active cycle after Board feedback", async () => {
    const seeded = await seedCompany("XSH");
    const { companyId, reviewerAgentId, implementerAgentId } = seeded;
    const { issueId, stageId } = await seedPendingReview({
      ...seeded, identifier: "XSH-1", requireReviewedSha: true, approvalUserId: "board-user",
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "board-user", status: "active", membershipRole: "owner",
    });
    const path = `/api/issues/${issueId}`;
    async function patchAs(agentId: string, body: Record<string, string>) {
      const run = await seedRun(companyId, agentId, issueId);
      const response = await request(app(agentActor(companyId, agentId, run))).patch(path).send(body);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response;
    }
    const first = await patchAs(reviewerAgentId, { decision: "approve", comment: `Reviewed-SHA: ${REVIEWED_SHA}` });
    const board = app({
      type: "board", userId: "board-user", companyIds: [companyId], source: "local_implicit", isInstanceAdmin: true,
    });
    await request(board).patch(path).send({ decision: "request_changes", comment: "Revise the patch." }).expect(200);
    const retry = await patchAs(implementerAgentId, { status: "done", comment: "Updated the patch." });
    expect(retry.body.executionState).toMatchObject({ currentStageId: stageId, completedStageIds: [], cycleDecisionIds: [] });

    const fresh = await patchAs(reviewerAgentId, { decision: "approve", comment: `Reviewed-SHA: ${"b".repeat(40)}` });
    expect(fresh.body.assigneeUserId).toBe("board-user");
    expect(fresh.body.executionState.currentStageId).toBe(first.body.executionState.currentStageId);
    const [persisted] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(persisted.executionState).toMatchObject({
      completedStageIds: [stageId], cycleDecisionIds: [fresh.body.executionState.lastDecisionId],
    });
    const history = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
    expect(history).toHaveLength(3);
    expect(history.map((row) => row.id)).toContain(first.body.executionState.lastDecisionId);
  });

  it("upgrades a legacy two-stage executionState across stage-2 changes_requested -> resubmit -> approve without replaying stage 1", async () => {
    const seeded = await seedCompany("XDL2");
    const approverAgentId = randomUUID();
    await db.insert(agents).values({
      id: approverAgentId,
      companyId: seeded.companyId,
      name: "XDL2 Approver",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const issueId = randomUUID();
    const reviewStageId = randomUUID();
    const approvalStageId = randomUUID();
    const priorCycleApprovalId = randomUUID();
    const reviewDecisionId = randomUUID();

    // Seed a legacy pre-deploy two-stage issue where review is already completed
    // and approval is pending, with NO `cycleDecisionIds` persisted yet.
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      identifier: "XDL2-1",
      title: "Legacy two-stage review then approval",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: approverAgentId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [
          {
            id: reviewStageId,
            type: "review",
            approvalsNeeded: 1,
            participants: [{ id: randomUUID(), type: "agent", agentId: seeded.reviewerAgentId }],
          },
          {
            id: approvalStageId,
            type: "approval",
            approvalsNeeded: 1,
            participants: [{ id: randomUUID(), type: "agent", agentId: approverAgentId }],
          },
        ],
      },
      executionState: {
        status: "pending",
        currentStageId: approvalStageId,
        currentStageIndex: 1,
        currentStageType: "approval",
        currentParticipant: { type: "agent", agentId: approverAgentId },
        returnAssignee: { type: "agent", agentId: seeded.implementerAgentId },
        completedStageIds: [reviewStageId],
        lastDecisionId: reviewDecisionId,
        lastDecisionOutcome: "approved",
        completionRequested: true,
      },
    });

    // Seed both a historical prior-cycle approval on stage 2 (must NOT leak into
    // this cycle) and the current-cycle approval on stage 1 (MUST be preserved).
    await db.insert(issueExecutionDecisions).values([
      {
        id: priorCycleApprovalId,
        companyId: seeded.companyId,
        issueId,
        stageId: approvalStageId,
        stageType: "approval",
        actorAgentId: approverAgentId,
        outcome: "approved",
        body: `Prior cycle approval.\n\nReviewed-SHA: ${REVIEWED_SHA}`,
        createdAt: new Date("2026-11-24T01:00:00.000Z"),
      },
      {
        id: reviewDecisionId,
        companyId: seeded.companyId,
        issueId,
        stageId: reviewStageId,
        stageType: "review",
        actorAgentId: seeded.reviewerAgentId,
        outcome: "approved",
        body: `Stage 1 review approved.\n\nReviewed-SHA: ${REVIEWED_SHA}`,
        createdAt: new Date("2026-11-25T01:00:00.000Z"),
      },
    ]);

    // 1. Approver requests changes at stage 2 (approval).
    const approverRun1 = await seedRun(seeded.companyId, approverAgentId, issueId);
    const changesRes = await request(app(agentActor(seeded.companyId, approverAgentId, approverRun1)))
      .patch(`/api/issues/${issueId}`)
      .send({
        decision: "request_changes",
        comment: "Please update release notes before final approval.",
      });
    expect(changesRes.status, JSON.stringify(changesRes.body)).toBe(200);
    expect(changesRes.body.status).toBe("in_progress");
    expect(changesRes.body.assigneeAgentId).toBe(seeded.implementerAgentId);
    const changesDecisionId = changesRes.body.executionState.lastDecisionId as string;
    expect(changesDecisionId).toBeTruthy();
    expect(changesRes.body.executionState).toMatchObject({
      status: "changes_requested",
      currentStageId: approvalStageId,
      completedStageIds: [reviewStageId],
      lastDecisionOutcome: "changes_requested",
      cycleDecisionIds: [reviewDecisionId, changesDecisionId],
    });
    expect(changesRes.body.executionState.cycleDecisionIds).not.toContain(priorCycleApprovalId);

    // 2. Implementer fixes and resubmits -> routes directly back to stage 2 (does NOT replay stage 1).
    const implRun1 = await seedRun(seeded.companyId, seeded.implementerAgentId, issueId);
    const resubmitRes = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRun1)))
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "done",
        comment: "Updated release notes; ready for final approval.",
      });
    expect(resubmitRes.status, JSON.stringify(resubmitRes.body)).toBe(200);
    expect(resubmitRes.body.status).toBe("in_review");
    expect(resubmitRes.body.assigneeAgentId).toBe(approverAgentId);
    expect(resubmitRes.body.executionState).toMatchObject({
      status: "pending",
      currentStageId: approvalStageId,
      currentStageType: "approval",
      completedStageIds: [reviewStageId],
      completionRequested: true,
      cycleDecisionIds: [reviewDecisionId, changesDecisionId],
    });

    // 3. Implementer still cannot strip the policy while stage 2 is unsatisfied
    // (the historical prior-cycle approval on stage 2 must not satisfy it).
    const stripRes = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRun1)))
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: null, status: "done" });
    expect(stripRes.status, JSON.stringify(stripRes.body)).toBe(403);
    expect(stripRes.body.code).toBe("execution_stage_removal_locked");

    // 4. Approver approves stage 2 -> issue completes directly to `done` without replaying stage 1!
    const approverRun2 = await seedRun(seeded.companyId, approverAgentId, issueId);
    const approveRes = await request(app(agentActor(seeded.companyId, approverAgentId, approverRun2)))
      .patch(`/api/issues/${issueId}`)
      .send({
        decision: "approve",
        comment: `Release notes look good.\n\nReviewed-SHA: ${REVIEWED_SHA}`,
      });
    expect(approveRes.status, JSON.stringify(approveRes.body)).toBe(200);
    expect(approveRes.body.status).toBe("done");
    const finalApprovalDecisionId = approveRes.body.executionState.lastDecisionId as string;
    expect(approveRes.body.executionState).toMatchObject({
      status: "completed",
      completedStageIds: [reviewStageId, approvalStageId],
      lastDecisionOutcome: "approved",
      cycleDecisionIds: [reviewDecisionId, changesDecisionId, finalApprovalDecisionId],
    });

    const [persistedIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(persistedIssue?.status).toBe("done");
    const allDecisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(allDecisions.filter((row) => row.stageId === reviewStageId)).toHaveLength(1);
    expect(allDecisions.filter((row) => row.stageId === approvalStageId)).toHaveLength(3);

    // 5. Reopening after completion still resets executionState and isolates the new cycle.
    const boardActor = {
      type: "board",
      userId: "board-user",
      companyIds: [seeded.companyId],
      source: "local_implicit",
      isInstanceAdmin: true,
    };
    const reopenRes = await request(app(boardActor))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "todo" });
    expect(reopenRes.status, JSON.stringify(reopenRes.body)).toBe(200);
    expect(reopenRes.body.executionState).toBeNull();

    const implRun2 = await seedRun(seeded.companyId, seeded.implementerAgentId, issueId);
    const postReopenStripRes = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRun2)))
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: null, status: "done" });
    expect(postReopenStripRes.status, JSON.stringify(postReopenStripRes.body)).toBe(403);
    expect(postReopenStripRes.body.code).toBe("execution_stage_removal_locked");
  });

  it("lets a reviewer request changes on a direct review issue with no return assignee, then re-pends it on a plugin head-SHA sync", async () => {
    // Mirrors the GitHub plugin's unlinked-PR review issue: created straight
    // into in_review on the reviewer with returnAssignee null.
    const seeded = await seedCompany("XDN");
    const issueId = randomUUID();
    const firstStageId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      identifier: "XDN-1",
      title: "Review unlinked PR",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: seeded.reviewerAgentId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: firstStageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: seeded.reviewerAgentId, userId: null }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: firstStageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: seeded.reviewerAgentId, userId: null },
        returnAssignee: null,
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });

    // 1. Reviewer requests changes: decision recorded, issue unassigned todo.
    const reviewerRun1 = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);
    const changesRes = await request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, reviewerRun1)))
      .patch(`/api/issues/${issueId}`)
      .send({ decision: "request_changes", comment: "The migration is missing a down step." });
    expect(changesRes.status, JSON.stringify(changesRes.body)).toBe(200);
    expect(changesRes.body).toMatchObject({ status: "todo", assigneeAgentId: null, assigneeUserId: null });
    expect(changesRes.body.executionState).toMatchObject({
      status: "changes_requested",
      currentStageId: firstStageId,
      returnAssignee: null,
      lastDecisionOutcome: "changes_requested",
      lastDecisionId: expect.any(String),
      changesRequestedCount: 1,
    });
    const [changesEvent] = await waitForDecisionEvents(1);
    expect(changesEvent!.payload).toMatchObject({ issueId, stageId: firstStageId, outcome: "changes_requested" });
    const decisionRows = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisionRows).toEqual([
      expect.objectContaining({
        id: changesRes.body.executionState.lastDecisionId,
        outcome: "changes_requested",
        actorAgentId: seeded.reviewerAgentId,
        body: "The migration is missing a down step.",
      }),
    ]);
    // No executor to bounce back to, so nobody is woken for the changes.
    const changesWakes = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.reason, "execution_changes_requested"));
    expect(changesWakes).toEqual([]);

    // 2. A new head SHA arrives: the plugin resets the issue to a fresh pending
    // review on the reviewer, the way syncReviewIssue does.
    const services = buildHostServices(db, "plugin-record-id", "test.execution-decisions", {
      forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }),
    } as any);
    const secondStageId = randomUUID();
    const repended = await services.issues.update({
      issueId,
      companyId: seeded.companyId,
      patch: {
        status: "in_review",
        assigneeAgentId: seeded.reviewerAgentId,
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [{
            id: secondStageId,
            type: "review",
            approvalsNeeded: 1,
            participants: [{ id: randomUUID(), type: "agent", agentId: seeded.reviewerAgentId, userId: null }],
          }],
        },
        executionState: {
          status: "pending",
          currentStageId: secondStageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: seeded.reviewerAgentId, userId: null },
          returnAssignee: null,
          reviewRequest: null,
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      } as any,
    });
    expect(repended).toMatchObject({ status: "in_review", assigneeAgentId: seeded.reviewerAgentId });
    const [persisted] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(persisted).toMatchObject({ status: "in_review", assigneeAgentId: seeded.reviewerAgentId, assigneeUserId: null });
    expect(persisted?.executionState).toMatchObject({
      status: "pending",
      currentStageId: secondStageId,
      currentParticipant: { type: "agent", agentId: seeded.reviewerAgentId },
      returnAssignee: null,
      lastDecisionOutcome: null,
    });

    // 3. The re-pended review is live again: the reviewer can decide on it.
    const reviewerRun2 = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);
    const secondChangesRes = await request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, reviewerRun2)))
      .patch(`/api/issues/${issueId}`)
      .send({ decision: "request_changes", comment: "Down step still missing." });
    expect(secondChangesRes.status, JSON.stringify(secondChangesRes.body)).toBe(200);
    expect(secondChangesRes.body).toMatchObject({ status: "todo", assigneeAgentId: null });
    expect(secondChangesRes.body.executionState).toMatchObject({
      status: "changes_requested",
      currentStageId: secondStageId,
      changesRequestedCount: 1,
    });
  });

  it.each([
    { label: "review only", completionRequested: undefined, finalStatus: "todo" },
    { label: "completion requested", completionRequested: true, finalStatus: "done" },
  ])("keeps a null return assignee through a two-stage direct review and wakes nobody on final approval ($label)", async ({ completionRequested, finalStatus }) => {
    // A plugin-created review (no executor) with two review stages: Stage 1
    // on the reviewer, Stage 2 on a second agent.
    const seeded = await seedCompany(completionRequested ? "XTD" : "XTT");
    const stage1Reviewer = seeded.reviewerAgentId;
    const stage2Reviewer = seeded.implementerAgentId;
    const issueId = randomUUID();
    const stage1Id = randomUUID();
    const stage2Id = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      identifier: `${completionRequested ? "XTD" : "XTT"}-1`,
      title: "Two-stage review of unlinked PR",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: stage1Reviewer,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [
          {
            id: stage1Id,
            type: "review",
            approvalsNeeded: 1,
            participants: [{ id: randomUUID(), type: "agent", agentId: stage1Reviewer, userId: null }],
          },
          {
            id: stage2Id,
            type: "review",
            approvalsNeeded: 1,
            participants: [{ id: randomUUID(), type: "agent", agentId: stage2Reviewer, userId: null }],
          },
        ],
      },
      executionState: {
        status: "pending",
        currentStageId: stage1Id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: stage1Reviewer, userId: null },
        returnAssignee: null,
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        ...(completionRequested ? { completionRequested } : {}),
      },
    });

    // Stage 1 approval advances to Stage 2 without recording the reviewer as executor.
    const run1 = await seedRun(seeded.companyId, stage1Reviewer, issueId);
    const stage1Res = await request(app(agentActor(seeded.companyId, stage1Reviewer, run1)))
      .patch(`/api/issues/${issueId}`)
      .send({ decision: "approve", comment: "Stage 1 looks good." });
    expect(stage1Res.status, JSON.stringify(stage1Res.body)).toBe(200);
    expect(stage1Res.body).toMatchObject({ status: "in_review", assigneeAgentId: stage2Reviewer });
    expect(stage1Res.body.executionState).toMatchObject({
      status: "pending",
      currentStageId: stage2Id,
      currentParticipant: { type: "agent", agentId: stage2Reviewer },
      returnAssignee: null,
      completedStageIds: [stage1Id],
    });

    // Stage 2 (final) approval: nobody to hand back to.
    const wakeIdsBeforeFinal = (await db.select().from(agentWakeupRequests)).map((wake) => wake.id);
    const run2 = await seedRun(seeded.companyId, stage2Reviewer, issueId);
    const stage2Res = await request(app(agentActor(seeded.companyId, stage2Reviewer, run2)))
      .patch(`/api/issues/${issueId}`)
      .send({ decision: "approve", comment: "Stage 2 approved." });
    expect(stage2Res.status, JSON.stringify(stage2Res.body)).toBe(200);
    expect(stage2Res.body).toMatchObject({ status: finalStatus, assigneeAgentId: null, assigneeUserId: null });
    expect(stage2Res.body.executionState).toMatchObject({
      status: "completed",
      returnAssignee: null,
      lastDecisionOutcome: "approved",
      completedStageIds: [stage1Id, stage2Id],
    });
    const [persisted] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(persisted).toMatchObject({ status: finalStatus, assigneeAgentId: null, assigneeUserId: null });

    const decisionRows = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisionRows.map((row) => [row.stageId, row.outcome]).sort()).toEqual(
      [[stage1Id, "approved"], [stage2Id, "approved"]].sort(),
    );

    // The Stage 1 reviewer is never woken, and the final approval wakes nobody.
    const stage1ReviewerWakes = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, stage1Reviewer));
    expect(stage1ReviewerWakes).toEqual([]);
    const wakesFromFinalApproval = (await db.select().from(agentWakeupRequests))
      .filter((wake) => !wakeIdsBeforeFinal.includes(wake.id));
    expect(wakesFromFinalApproval).toEqual([]);
  });

  it("lets the executor start a fresh review cycle from a completed workflow via in_review without reusing prior-cycle approvals (APP-4270)", async () => {
    const seeded = await seedCompany("XRC");
    const approverAgentId = randomUUID();
    await db.insert(agents).values({
      id: approverAgentId,
      companyId: seeded.companyId,
      name: "XRC Approver",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const issueId = randomUUID();
    const reviewStageId = randomUUID();
    const approvalStageId = randomUUID();
    const reviewParticipantId = randomUUID();
    const approvalParticipantId = randomUUID();
    const cycle1Sha = REVIEWED_SHA;
    const cycle2Sha = "fedcba9876543210fedcba9876543210fedcba98";

    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      identifier: "XRC-1",
      title: "XRC-1",
      description: "Tracked PR: https://github.com/org/repo/pull/918",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: seeded.reviewerAgentId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [
          {
            id: reviewStageId,
            type: "review",
            approvalsNeeded: 1,
            requireReviewedSha: true,
            participants: [{ id: reviewParticipantId, type: "agent", agentId: seeded.reviewerAgentId }],
          },
          {
            id: approvalStageId,
            type: "approval",
            approvalsNeeded: 1,
            participants: [{ id: approvalParticipantId, type: "agent", agentId: approverAgentId }],
          },
        ],
      },
      executionState: {
        status: "pending",
        currentStageId: reviewStageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: seeded.reviewerAgentId, userId: null },
        returnAssignee: { type: "agent", agentId: seeded.implementerAgentId, userId: null },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        completionRequested: false,
        cycleDecisionIds: [],
      },
    });

    // Cycle 1: Reviewer approves stage 1, Approver approves stage 2 -> handed back to executor in_progress with status=completed.
    const reviewerRun1 = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);
    const review1Res = await request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, reviewerRun1)))
      .patch(`/api/issues/${issueId}`)
      .send({
        decision: "approve",
        comment: `Cycle 1 reviewed.\n\nReviewed-SHA: ${cycle1Sha}`,
      });
    expect(review1Res.status, JSON.stringify(review1Res.body)).toBe(200);
    const cycle1ReviewId = review1Res.body.executionState.lastDecisionId as string;

    const approverRun1 = await seedRun(seeded.companyId, approverAgentId, issueId);
    const approve1Res = await request(app(agentActor(seeded.companyId, approverAgentId, approverRun1)))
      .patch(`/api/issues/${issueId}`)
      .send({
        decision: "approve",
        comment: "Cycle 1 approved.",
      });
    expect(approve1Res.status, JSON.stringify(approve1Res.body)).toBe(200);
    expect(approve1Res.body.status).toBe("in_progress");
    expect(approve1Res.body.assigneeAgentId).toBe(seeded.implementerAgentId);
    const cycle1ApprovalId = approve1Res.body.executionState.lastDecisionId as string;
    expect(approve1Res.body.executionState).toMatchObject({
      status: "completed",
      completedStageIds: [reviewStageId, approvalStageId],
      cycleDecisionIds: [cycle1ReviewId, cycle1ApprovalId],
      lastDecisionOutcome: "approved",
    });

    for (const runId of [reviewerRun1, approverRun1]) {
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
    }

    // Guard: executor cannot weaken requireReviewedSha on a PR-backed issue while restarting review.
    const implRun1 = await seedRun(seeded.companyId, seeded.implementerAgentId, issueId);
    const weakenOnRestartRes = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRun1)))
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [
            {
              id: reviewStageId,
              type: "review",
              approvalsNeeded: 1,
              requireReviewedSha: false,
              participants: [{ id: reviewParticipantId, type: "agent", agentId: seeded.reviewerAgentId }],
            },
            {
              id: approvalStageId,
              type: "approval",
              approvalsNeeded: 1,
              participants: [{ id: approvalParticipantId, type: "agent", agentId: approverAgentId }],
            },
          ],
        },
      });
    expect(weakenOnRestartRes.status, JSON.stringify(weakenOnRestartRes.body)).toBe(422);
    expect(weakenOnRestartRes.body.details).toMatchObject({ code: "reviewed_sha_relax_reason_required" });

    // Guard: executor also cannot swap stage participants while restarting review.
    const swapParticipantOnRestartRes = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRun1)))
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [
            {
              id: reviewStageId,
              type: "review",
              approvalsNeeded: 1,
              requireReviewedSha: true,
              participants: [{ id: reviewParticipantId, type: "agent", agentId: approverAgentId }],
            },
            {
              id: approvalStageId,
              type: "approval",
              approvalsNeeded: 1,
              participants: [{ id: approvalParticipantId, type: "agent", agentId: approverAgentId }],
            },
          ],
        },
      });
    expect(swapParticipantOnRestartRes.status, JSON.stringify(swapParticipantOnRestartRes.body)).toBe(422);
    expect(swapParticipantOnRestartRes.body.details).toMatchObject({ code: "execution_policy_stages_protected" });

    // PR head moved: executor restarts the review cycle directly with status: "in_review" + reviewRequest.
    const reviewRequest = { instructions: `Rebuilt PR head ${cycle2Sha}; please re-review.` };
    const restartRes = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRun1)))
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        reviewRequest,
      });
    expect(restartRes.status, JSON.stringify(restartRes.body)).toBe(200);
    expect(restartRes.body.status).toBe("in_review");
    expect(restartRes.body.assigneeAgentId).toBe(seeded.reviewerAgentId);
    expect(restartRes.body.executionState).toMatchObject({
      status: "pending",
      currentStageId: reviewStageId,
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: seeded.reviewerAgentId, userId: null },
      returnAssignee: { type: "agent", agentId: seeded.implementerAgentId, userId: null },
      reviewRequest,
      completedStageIds: [],
      cycleDecisionIds: [],
      completionRequested: false,
    });

    // Guards in Cycle 2: executor cannot jump to done using Cycle 1's approvals.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, implRun1));
    const implRun2 = await seedRun(seeded.companyId, seeded.implementerAgentId, issueId);
    const prematureDoneRes = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRun2)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "done", comment: "Trying to skip Cycle 2" });
    expect(prematureDoneRes.status, JSON.stringify(prematureDoneRes.body)).toBe(422);
    expect(prematureDoneRes.body.details).toMatchObject({ code: "active_reviewer_required" });

    // Cycle 2: Reviewer approves stage 1 -> advances to approval stage (does not reuse Cycle 1's approval).
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, implRun2));
    const reviewerRun2 = await seedRun(seeded.companyId, seeded.reviewerAgentId, issueId);
    const review2Res = await request(app(agentActor(seeded.companyId, seeded.reviewerAgentId, reviewerRun2)))
      .patch(`/api/issues/${issueId}`)
      .send({
        decision: "approve",
        comment: `Cycle 2 reviewed.\n\nReviewed-SHA: ${cycle2Sha}`,
      });
    expect(review2Res.status, JSON.stringify(review2Res.body)).toBe(200);
    expect(review2Res.body.status).toBe("in_review");
    expect(review2Res.body.assigneeAgentId).toBe(approverAgentId);
    const cycle2ReviewId = review2Res.body.executionState.lastDecisionId as string;
    expect(review2Res.body.executionState).toMatchObject({
      status: "pending",
      currentStageId: approvalStageId,
      currentStageIndex: 1,
      completedStageIds: [reviewStageId],
      cycleDecisionIds: [cycle2ReviewId],
    });

    // Cycle 2: Approver approves stage 2 -> returns to executor with only Cycle 2 decision IDs.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, reviewerRun2));
    const approverRun2 = await seedRun(seeded.companyId, approverAgentId, issueId);
    const approve2Res = await request(app(agentActor(seeded.companyId, approverAgentId, approverRun2)))
      .patch(`/api/issues/${issueId}`)
      .send({
        decision: "approve",
        comment: "Cycle 2 approved.",
      });
    expect(approve2Res.status, JSON.stringify(approve2Res.body)).toBe(200);
    expect(approve2Res.body.status).toBe("in_progress");
    expect(approve2Res.body.assigneeAgentId).toBe(seeded.implementerAgentId);
    const cycle2ApprovalId = approve2Res.body.executionState.lastDecisionId as string;
    expect(approve2Res.body.executionState).toMatchObject({
      status: "completed",
      completedStageIds: [reviewStageId, approvalStageId],
      cycleDecisionIds: [cycle2ReviewId, cycle2ApprovalId],
      lastDecisionOutcome: "approved",
    });

    // Executor closes the issue as done with fresh Cycle 2 approvals.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, approverRun2));
    const implRun3 = await seedRun(seeded.companyId, seeded.implementerAgentId, issueId);
    const doneRes = await request(app(agentActor(seeded.companyId, seeded.implementerAgentId, implRun3)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "done", comment: "Merged and delivered." });
    expect(doneRes.status, JSON.stringify(doneRes.body)).toBe(200);
    expect(doneRes.body.status).toBe("done");
  });
});

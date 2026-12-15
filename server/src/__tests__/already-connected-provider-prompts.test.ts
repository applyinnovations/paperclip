import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  connectionGrants,
  connectionIntentDeliveries,
  createDb,
  heartbeatRuns,
  issueComments,
  issueThreadInteractions,
  issues,
  runIdentityContexts,
  toolApplications,
  toolConnectionInstalls,
  toolConnections,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET, questionSetToAskUserQuestionsPayload } from "@paperclipai/shared";
import type { RuntimeToolsTokenClaims } from "../runtime-tools-token.js";
import { connectionIntentService } from "../services/connection-intents.js";
import { connectionIntentDeliveryService } from "../services/connection-intent-delivery.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { satisfiedConnectionIntentService } from "../services/satisfied-connection-intents.js";
import { setRuntimeProviderAccessDepsForTests } from "../services/runtime-provider-access.js";
import type { RunMcpServerConfig } from "../services/run-mcp-servers.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// APP-2074: agents asked the board to "Connect" providers the company already
// reaches: GitHub through the operator GitHub App (no tool connection row) and
// Grafana through an operator-run MCP server (a Composio provider question).
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("prompts for already connected providers", () => {
  let db!: ReturnType<typeof createDb>;
  let cleanup: (() => Promise<void>) | undefined;
  let companyId!: string;
  let agentId!: string;
  let issueId!: string;
  let claims!: RuntimeToolsTokenClaims;
  const owner = "provider-owner";

  // Runtime access is process configuration; each test sets what is "connected".
  let githubApp: "available" | "not_applicable" | "unavailable" = "not_applicable";
  let grafanaServer = false;
  let grafanaToken = true;
  const grafana = (): RunMcpServerConfig => ({
    name: "grafana", url: "https://grafana.example.test/mcp", companyIds: new Set([companyId]),
    agentUrlKeys: new Set(["verifier"]), tokenUrl: "https://auth.example.test/token", clientId: "paperclip",
    clientSecretFile: "/run/secrets/grafana", scopes: ["mcp"],
  });

  beforeAll(async () => {
    const temp = await startEmbeddedPostgresTestDatabase("paperclip-connected-provider-prompts-");
    cleanup = temp.cleanup;
    db = createDb(temp.connectionString);
    await db.insert(authUsers).values({ id: owner, name: "Owner", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date() });
  }, 60_000);
  afterAll(async () => { await cleanup?.(); });

  beforeEach(async () => {
    await db.execute(sql`truncate table companies cascade`);
    githubApp = "not_applicable";
    grafanaServer = false;
    grafanaToken = true;
    setRuntimeProviderAccessDepsForTests({
      runMcpServers: () => grafanaServer ? [grafana()] : [],
      runMcpTokens: { get: async () => grafanaToken ? { token: "upstream" } : { reason: "token_endpoint_unreachable" } },
      githubApp: {
        resolve: async () => githubApp === "available"
          ? { status: "available", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), appId: "1", installationId: "2",
            credential: { token: "installation", source: "github_app", secretName: null } }
          : githubApp === "unavailable" ? { status: "unavailable", error: "App key rejected" } : { status: "not_applicable" },
      },
    });
    companyId = randomUUID();
    agentId = randomUUID();
    issueId = randomUUID();
    const runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Connected providers", issuePrefix: `P${companyId.slice(0, 4).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Verifier", role: "qa", status: "active", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Verify release", status: "in_progress", priority: "medium",
      assigneeAgentId: agentId, responsibleUserId: owner });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", responsibleUserId: owner, contextSnapshot: { issueId } });
    claims = { sub: agentId, company_id: companyId, run_id: runId, responsible_user_id: owner, scope: "connection_intents", iat: 1, exp: 2, instance_id: "test" };
  });
  afterEach(() => { setRuntimeProviderAccessDepsForTests(null); });

  const cards = () => db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, issueId));
  const suppressed = () => db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "connection.request_suppressed")));
  const providerQuestion = (slug = "grafana") => ({
    kind: "ask_user_questions" as const,
    idempotencyKey: `${slug}-provider:${randomUUID()}`,
    payload: { version: 1 as const, questions: [{ id: `connection-provider:${slug}`, prompt: `Connect ${slug} through an external service?`,
      selectionMode: "single" as const, required: true, options: [{ id: `via:composio:${slug}`, label: "Composio" }, { id: "none", label: "None for now" }] }] },
  });
  const createQuestion = (input = providerQuestion()) => issueThreadInteractionService(db).create({ id: issueId, companyId }, input, { agentId, runId: claims.run_id });

  describe("GitHub tool request (connection_intent without purpose)", () => {
    it("still creates the card when the company has no operator GitHub App", async () => {
      for (const toolNames of [undefined, ["create_pull_request"]]) {
        await db.delete(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, issueId));
        const result = await connectionIntentService(db).request(claims, "github", toolNames ? { toolNames } : {});
        expect(result).toMatchObject({ state: "needs_user_action", service: "github" });
        expect(await cards()).toHaveLength(1);
      }
      expect(await suppressed()).toHaveLength(0);
    });

    // APP-5696 (APP-4579, APP-4606): a company that manages GitHub through its
    // operator App must never get a board card asking for a personal token.
    for (const state of ["available", "unavailable"] as const) {
      for (const toolNames of [undefined, ["create_pull_request"]]) {
        it(`never asks the board for a personal GitHub token when the App is configured (token ${state}${toolNames ? ", with toolNames" : ""})`, async () => {
          githubApp = state;
          const result = await connectionIntentService(db).request(claims, "github", toolNames ? { toolNames } : {});
          expect(result).toMatchObject({ state: "ready", service: "github", connectionId: null, interactionId: null });
          expect(result.instruction).toContain("operator GitHub App");
          expect(result.instruction).toContain("personal GitHub access token (PAT)");
          expect(result.instruction).toContain("block this task on a tooling issue");
          if (state === "unavailable") expect(result.instruction).toContain("could not issue an installation token");
          expect(await cards()).toHaveLength(0);
          expect((await suppressed())[0]?.details).toMatchObject({ serviceSlug: "github", runtimeAccess: "github_app",
            githubAppTokenAvailable: state === "available",
            reason: state === "available" ? "provider_already_connected" : "operator_github_app_managed" });
        });
      }
    }

    it("refuses a GitHub provider-choice question while the App is configured, even if it cannot mint a token", async () => {
      githubApp = "unavailable";
      await expect(createQuestion(providerQuestion("github"))).rejects.toMatchObject({ status: 409,
        details: { code: "interaction_provider_already_connected", serviceSlug: "github" } });
      expect(await cards()).toHaveLength(0);
      expect((await suppressed())[0]?.details).toMatchObject({ serviceSlug: "github", runtimeAccess: "github_app" });
    });

    it("does not suppress the card when the App source reports no App for this company", async () => {
      setRuntimeProviderAccessDepsForTests({
        githubApp: { configured: () => false, resolve: async () => ({ status: "unavailable", error: "GitHub Apps file is invalid" }) },
      });
      expect(await connectionIntentService(db).request(claims, "github")).toMatchObject({ state: "needs_user_action" });
      expect(await suppressed()).toHaveLength(0);
    });

    it("returns an already-connected result instead of a board card and logs it", async () => {
      githubApp = "available";
      const result = await connectionIntentService(db).request(claims, "github");
      expect(result).toMatchObject({ state: "ready", service: "github", connectionId: null, interactionId: null });
      expect(result.instruction).toContain("operator GitHub App");
      expect(result.instruction).toContain("runtime, MCP or credential fault");
      expect(await cards()).toHaveLength(0);
      expect((await suppressed())[0]?.details).toMatchObject({ serviceSlug: "github", runtimeAccess: "github_app", reason: "provider_already_connected" });
    });

    // A card created before the company configured its App (or before this
    // release) is retired once the App issues a token.
    const pendingGitHubCard = async () => (await connectionIntentService(db).request(claims, "github")).interactionId!;

    it("retires a pending card once GitHub works and wakes the agent once", async () => {
      const interactionId = await pendingGitHubCard();
      await satisfiedConnectionIntentService(db).sweepPending();
      expect((await cards())[0]!.status).toBe("pending");

      githubApp = "available";
      expect(await satisfiedConnectionIntentService(db).sweepPending()).toMatchObject({ satisfied: 1 });
      const [card] = await cards();
      expect(card).toMatchObject({ id: interactionId, status: "expired" });
      expect(card!.result).toMatchObject({ outcome: "expired", connectionId: null });
      expect((card!.result as { instruction?: string }).instruction).toContain("operator GitHub App");

      const wakeup = vi.fn(async (_agent: string, opts: { idempotencyKey: string }) => {
        await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation", status: "queued", idempotencyKey: opts.idempotencyKey });
        return null;
      });
      const delivery = connectionIntentDeliveryService(db, { wakeup } as never);
      await delivery.deliver(interactionId!);
      await delivery.deliver(interactionId!);
      expect(wakeup).toHaveBeenCalledTimes(1);
      expect(wakeup).toHaveBeenCalledWith(agentId, expect.objectContaining({ requestedByActorType: "system", requestedByActorId: "connection-reconciliation" }));
      const [row] = await db.select().from(connectionIntentDeliveries).where(eq(connectionIntentDeliveries.interactionId, interactionId!));
      expect(row?.deliveredAt).not.toBeNull();
    });

    it("does not wake the agent if the access disappeared before delivery", async () => {
      const interactionId = await pendingGitHubCard();
      githubApp = "available";
      await satisfiedConnectionIntentService(db).sweepPending();
      githubApp = "unavailable";
      const wakeup = vi.fn();
      await connectionIntentDeliveryService(db, { wakeup } as never).deliver(interactionId!);
      expect(wakeup).not.toHaveBeenCalled();
    });

    // The runtime fails closed on a configured managed GitHub identity instead
    // of falling back to the App, so the App alone does not make GitHub usable.
    const installManagedGitHubNeedingReconnect = async () => {
      const applicationId = randomUUID();
      const connectionId = randomUUID();
      await db.insert(toolApplications).values({ id: applicationId, companyId, name: "GitHub", type: "rest_api" });
      await db.insert(toolConnections).values({ id: connectionId, companyId, applicationId, name: "GitHub", uid: `github-${connectionId}`,
        transport: "mcp_remote", authKind: "oauth", credentialPolicy: "per_user", status: "active", enabled: true,
        config: { sourceTemplateKey: "github" } });
      await db.insert(toolConnectionInstalls).values({ companyId, connectionId, targetType: "company", targetId: companyId });
      await db.insert(connectionGrants).values({ companyId, connectionId, kind: "user", subjectUserId: owner, status: "needs_reauthorization" });
    };

    it("keeps the card actionable when the selected managed identity needs reconnecting, even with the App available", async () => {
      githubApp = "available";
      await installManagedGitHubNeedingReconnect();
      const result = await connectionIntentService(db).request(claims, "github");
      expect(result).toMatchObject({ state: "needs_user_action", service: "github" });
      expect(await suppressed()).toHaveLength(0);

      // Repeated sweeps leave it pending and never queue a continuation.
      await satisfiedConnectionIntentService(db).sweepPending();
      await satisfiedConnectionIntentService(db).sweepPending();
      expect(await cards()).toEqual([expect.objectContaining({ id: result.interactionId, status: "pending" })]);
      expect(await db.select().from(connectionIntentDeliveries).where(eq(connectionIntentDeliveries.companyId, companyId))).toHaveLength(0);
      const wakeup = vi.fn();
      await connectionIntentDeliveryService(db, { wakeup } as never).sweepPending();
      expect(wakeup).not.toHaveBeenCalled();
      expect((await cards())[0]!.status).toBe("pending");
    });

    it("keeps the card when a company GitHub token secret, not the App, is what runtime selects", async () => {
      githubApp = "available";
      setRuntimeProviderAccessDepsForTests({
        githubApp: { resolve: async () => ({ status: "available", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), appId: "1",
          installationId: "2", credential: { token: "installation", source: "github_app", secretName: null } }) },
        githubSecrets: { getByName: async (_company, name) => name === "GITHUB_TOKEN" ? { id: "secret" } : null },
      });
      expect(await connectionIntentService(db).request(claims, "github")).toMatchObject({ state: "needs_user_action" });
    });

    // A run identity context routes every token profile through the run's
    // credential export policy, which can refuse a token the App could mint.
    const withIdentityContext = async (runId = claims.run_id!) => {
      const [context] = await db.insert(runIdentityContexts).values({ companyId, runId, revision: 1, responsibleUserId: owner,
        cause: "instruction", correlationId: `dispatch-${runId}` }).returning();
      await db.update(heartbeatRuns).set({ activeIdentityContextId: context!.id }).where(eq(heartbeatRuns.id, runId));
    };

    // APP-7112: every run now carries an identity context, so treating any context
    // as "not the App" left GitHub cards pending although runtime used the App.
    for (const profile of ["write", "review"] as const) {
      it(`treats GitHub as connected for a ${profile}-profile run whose identity context exports credentials`, async () => {
        githubApp = "available";
        await db.update(agents).set({ permissions: { githubTokenProfile: profile } }).where(eq(agents.id, agentId));
        await withIdentityContext();
        expect(await connectionIntentService(db).request(claims, "github")).toMatchObject({ state: "ready", interactionId: null });
        expect(await cards()).toHaveLength(0);
      });
    }

    it("retires a card asked by an ended run with an identity context once the App works", async () => {
      await withIdentityContext();
      const { interactionId } = await connectionIntentService(db).request(claims, "github");
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, claims.run_id!));
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, issueId));
      await satisfiedConnectionIntentService(db).sweepPending();
      expect((await cards())[0]!.status).toBe("pending");

      githubApp = "available";
      expect(await satisfiedConnectionIntentService(db).sweepPending()).toMatchObject({ satisfied: 1 });
      expect((await cards())[0]).toMatchObject({ id: interactionId, status: "expired", result: { outcome: "expired", connectionId: null } });
    });

    it("keeps the card when the identity context's export policy refuses the run", async () => {
      await withIdentityContext();
      const { interactionId } = await connectionIntentService(db).request(claims, "github");
      await db.update(issues).set({ sourceTrust: { preset: LOW_TRUST_REVIEW_PRESET, disposition: "quarantined", sourceIssueId: issueId } })
        .where(eq(issues.id, issueId));
      githubApp = "available";
      await satisfiedConnectionIntentService(db).sweepPending();
      expect(await cards()).toEqual([expect.objectContaining({ id: interactionId, status: "pending" })]);
    });

    // APP-7250: the APP-5696 operator-App route follows the same identity-context
    // policy, so a configured App that cannot mint a token still never asks the
    // board for a PAT on an exporting run, while a refused run gets the card.
    it("routes an exporting identity-context run to the operator App even when it cannot mint a token", async () => {
      githubApp = "unavailable";
      await withIdentityContext();
      const result = await connectionIntentService(db).request(claims, "github");
      expect(result).toMatchObject({ state: "ready", service: "github", interactionId: null });
      expect(result.instruction).toContain("could not issue an installation token");
      expect((await suppressed())[0]?.details).toMatchObject({ serviceSlug: "github", reason: "operator_github_app_managed" });

      await db.update(issues).set({ sourceTrust: { preset: LOW_TRUST_REVIEW_PRESET, disposition: "quarantined", sourceIssueId: issueId } })
        .where(eq(issues.id, issueId));
      expect(await connectionIntentService(db).request(claims, "github")).toMatchObject({ state: "needs_user_action", service: "github" });
      expect(await cards()).toHaveLength(1);
    });

    it("keeps the card when the identity context's responsible user has a managed GitHub identity", async () => {
      githubApp = "available";
      await installManagedGitHubNeedingReconnect();
      await withIdentityContext();
      expect(await connectionIntentService(db).request(claims, "github")).toMatchObject({ state: "needs_user_action", service: "github" });
    });

    for (const profile of ["review", "read-only"] as const) {
      it(`keeps a ${profile}-profile card when the asking run's identity context cannot be read, even with the App available`, async () => {
        githubApp = "available";
        await db.update(agents).set({ permissions: { githubTokenProfile: profile } }).where(eq(agents.id, agentId));
        await db.update(heartbeatRuns).set({ activeIdentityContextId: randomUUID() }).where(eq(heartbeatRuns.id, claims.run_id!));
        const result = await connectionIntentService(db).request(claims, "github");
        expect(result).toMatchObject({ state: "needs_user_action", service: "github" });
        expect(await suppressed()).toHaveLength(0);

        await satisfiedConnectionIntentService(db).sweepPending();
        await satisfiedConnectionIntentService(db).sweepPending();
        expect(await cards()).toEqual([expect.objectContaining({ id: result.interactionId, status: "pending" })]);
        expect(await db.select().from(connectionIntentDeliveries).where(eq(connectionIntentDeliveries.companyId, companyId))).toHaveLength(0);
        const wakeup = vi.fn();
        await connectionIntentDeliveryService(db, { wakeup } as never).sweepPending();
        expect(wakeup).not.toHaveBeenCalled();
        expect((await cards())[0]!.status).toBe("pending");
      });

      it(`treats GitHub as connected for a ${profile}-profile run without an identity context`, async () => {
        githubApp = "available";
        await db.update(agents).set({ permissions: { githubTokenProfile: profile } }).where(eq(agents.id, agentId));
        expect(await connectionIntentService(db).request(claims, "github")).toMatchObject({ state: "ready", interactionId: null });
        expect(await cards()).toHaveLength(0);
      });
    }

    it("expires the card when its issue closes", async () => {
      await connectionIntentService(db).request(claims, "github");
      await issueThreadInteractionService(db).expirePendingInteractionsForTerminalIssue({ id: issueId, companyId, status: "done" });
      expect((await cards())[0]).toMatchObject({ status: "expired", result: { outcome: "expired" } });
    });
  });

  describe("Grafana provider choice (connection-provider:grafana question)", () => {
    it("still asks for a provider when Grafana really is not reachable", async () => {
      for (const configured of [false, true]) {
        grafanaServer = configured;
        grafanaToken = false; // configured but the operator credential is broken: not usable
        const search = await connectionIntentService(db).search(claims, "Grafana");
        expect(search.providerQuestion?.id).toBe("connection-provider:grafana");
      }
      expect((await createQuestion()).status).toBe("pending");
      expect(await suppressed()).toHaveLength(0);
    });

    it("does not offer or accept a provider question when the run MCP server is available", async () => {
      grafanaServer = true;
      const search = await connectionIntentService(db).search(claims, "Grafana");
      expect(search.providerQuestion).toBeUndefined();
      expect(search.results).toEqual([]);
      expect(search.instruction).toContain("operator-run MCP server \"grafana\"");

      await expect(createQuestion()).rejects.toMatchObject({ status: 409, details: { code: "interaction_provider_already_connected" } });
      expect(await cards()).toHaveLength(0);
      expect((await suppressed())[0]?.details).toMatchObject({ serviceSlug: "grafana", runtimeAccess: "run_mcp_server", runMcpServer: "grafana" });
    });

    it("does not suppress the server for an agent it is not configured for", async () => {
      grafanaServer = true;
      await db.update(agents).set({ name: "Code Reviewer" }).where(eq(agents.id, agentId));
      expect((await connectionIntentService(db).search(claims, "Grafana")).providerQuestion?.id).toBe("connection-provider:grafana");
      expect((await createQuestion()).status).toBe("pending");
    });

    it("withdraws a pending question once Grafana is reachable, without recording a user decline", async () => {
      const question = await createQuestion();
      expect(await satisfiedConnectionIntentService(db).sweepPending()).toMatchObject({ satisfied: 0 });
      expect((await cards())[0]!.status).toBe("pending");

      grafanaServer = true;
      expect(await satisfiedConnectionIntentService(db).sweepPending()).toMatchObject({ satisfied: 1 });
      const [withdrawn] = await cards();
      expect(withdrawn).toMatchObject({ id: question.id, status: "cancelled", resolvedByUserId: null, resolvedByAgentId: null,
        result: { outcome: "withdrawn" } });
      const [logged] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId),
        eq(activityLog.action, "issue.thread_interaction_withdrawn")));
      expect(logged).toMatchObject({ actorType: "system", actorId: "connection-reconciliation",
        details: expect.objectContaining({ serviceSlug: "grafana", runtimeAccess: "run_mcp_server" }) });

      // If access is later lost, the system withdrawal is not a "user declined" answer.
      grafanaServer = false;
      const search = await connectionIntentService(db).search(claims, "Grafana");
      expect(search.instruction).not.toContain("declined");
      expect(search.providerQuestion?.id).toBe("connection-provider:grafana");
    });

    // A native request_human_input question keeps its run waiting for the answer.
    const createNativeQuestion = async (runStatus: "running" | "succeeded") => {
      const nativeRunId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: nativeRunId, companyId, agentId, status: runStatus, runtimeMode: "native",
        nativeIssueId: issueId, responsibleUserId: owner, contextSnapshot: { issueId } });
      const questionSet = { schema: "paperclip.question_set.v1" as const, questions: [{ id: "connection-provider:grafana",
        prompt: "Connect Grafana through an external service?", required: true, answerMode: "single_select" as const,
        options: [{ id: "via:composio:grafana", label: "Composio" }, { id: "none", label: "None for now" }] }] };
      const [row] = await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "ask_user_questions", status: "pending",
        continuationPolicy: "wake_assignee", createdByAgentId: agentId, sourceRunId: nativeRunId, addresseeUserId: owner,
        idempotencyKey: `paperclip-runner-question:${nativeRunId}:request-1`,
        payload: { ...questionSetToAskUserQuestionsPayload(questionSet as never), runtimeRequestId: "request-1", supersedeOnUserComment: false } })
        .returning();
      return { question: row!, nativeRunId };
    };
    const recordingWakeup = () => vi.fn(async (_agent: string, opts: { idempotencyKey: string }) => {
      await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation", status: "queued", idempotencyKey: opts.idempotencyKey })
        .onConflictDoNothing();
      return null;
    });

    for (const runStatus of ["running", "succeeded"] as const) {
      it(`settles a native question through the native lifecycle when its run is ${runStatus === "running" ? "live" : "ended"}`, async () => {
        const { question, nativeRunId } = await createNativeQuestion(runStatus);
        const wakeup = recordingWakeup();
        // Not connected yet: the question stays pending and nothing wakes.
        expect(await satisfiedConnectionIntentService(db, { wakeup: wakeup as never }).sweepPending()).toMatchObject({ satisfied: 0 });
        expect((await cards())[0]!.status).toBe("pending");

        grafanaServer = true;
        expect(await satisfiedConnectionIntentService(db, { wakeup: wakeup as never }).sweepPending()).toMatchObject({ satisfied: 1, failed: 0 });
        // Withdrawn by the system, never answered on the user's behalf.
        expect((await cards())[0]).toMatchObject({ id: question.id, status: "cancelled", resolvedByUserId: null, resolvedByAgentId: null,
          result: { outcome: "withdrawn" } });
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, nativeRunId));
        const marker = (run!.contextSnapshot as Record<string, unknown>).nativeQuestionCancellation;
        if (runStatus === "running") {
          // The heartbeat recovery sweep consumes this marker to cancel the waiting run.
          expect(marker).toMatchObject({ version: 1, issueId, kind: "interaction_withdrawn", interactionId: question.id });
        } else {
          expect(marker).toBeUndefined();
        }
        expect(wakeup).toHaveBeenCalledTimes(1);
        expect(wakeup).toHaveBeenCalledWith(agentId, expect.objectContaining({ requestedByActorType: "system",
          idempotencyKey: `provider-choice-withdrawn:${question.id}`,
          contextSnapshot: expect.objectContaining({ providerChoiceResolution: "already_connected",
            providerChoiceInstruction: expect.stringContaining("operator-run MCP server") }) }));
        const [logged] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId),
          eq(activityLog.action, "issue.thread_interaction_withdrawn")));
        expect(logged?.details).toMatchObject({ nativeQuestion: true, nativeRunCancellationRequested: runStatus === "running" ? nativeRunId : null });

        // Repeat sweeps find nothing left to settle and do not wake again.
        expect(await satisfiedConnectionIntentService(db, { wakeup: wakeup as never }).sweepPending()).toMatchObject({ scanned: 0, satisfied: 0 });
        expect(wakeup).toHaveBeenCalledTimes(1);
      });
    }

    it("expires the provider question when the issue is done, even when retained as history", async () => {
      const question = await createQuestion();
      const [ordinary] = await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "ask_user_questions", status: "pending",
        createdByAgentId: agentId, payload: { version: 1, questions: [{ id: "scope", prompt: "Which scope?", selectionMode: "single",
          required: true, options: [{ id: "a", label: "A" }] }] } }).returning();
      // A later human comment turns both into historical questions on completion.
      await db.insert(issueComments).values({ companyId, issueId, authorUserId: owner, body: "Thanks", createdAt: new Date(Date.now() + 1000) });
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
      await issueThreadInteractionService(db).expirePendingInteractionsForTerminalIssue({ id: issueId, companyId, status: "done" });
      const rows = await cards();
      expect(rows.find(row => row.id === question.id)).toMatchObject({ status: "expired", result: { outcome: "issue_closed" } });
      expect(rows.find(row => row.id === ordinary!.id)?.status).toBe("pending");
    });
  });
});

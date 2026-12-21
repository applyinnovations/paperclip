import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, issues, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { isInAgentChainOfCommand } from "../services/agent-chain-of-command.js";
import { issueService } from "../services/issues.js";
import {
  closeTestDatabase,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("agent chain of command and the delegation-cycle guard", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-chain-of-command-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await closeTestDatabase(db, tempDb);
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Chain Co",
      issuePrefix: `C${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function seedAgent(companyId: string, name: string, reportsTo: string | null) {
    const id = randomUUID();
    await db.insert(agents).values({
      id,
      companyId,
      name,
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
      reportsTo,
    });
    return id;
  }

  /** An open issue filed by `filerId` under an open root: the shaped finding. */
  async function seedFinding(companyId: string, filerId: string) {
    const rootId = randomUUID();
    const findingId = randomUUID();
    await db.insert(issues).values([
      { id: rootId, companyId, title: "Root task", status: "in_progress", priority: "medium",
        issueNumber: 1, identifier: "CHAIN-1" },
      { id: findingId, companyId, title: "Filed finding", status: "todo", priority: "medium",
        parentId: rootId, createdByAgentId: filerId, issueNumber: 2, identifier: "CHAIN-2" },
    ]);
    return findingId;
  }

  it("resolves direct and skip-level managers, not reports, peers or self", async () => {
    const companyId = await seedCompany();
    const vpId = await seedAgent(companyId, "VP", null);
    const ctoId = await seedAgent(companyId, "CTO", vpId);
    const engineerId = await seedAgent(companyId, "Engineer", ctoId);
    const peerId = await seedAgent(companyId, "Peer", ctoId);

    expect(await isInAgentChainOfCommand(db, engineerId, ctoId)).toBe(true);
    expect(await isInAgentChainOfCommand(db, engineerId, vpId)).toBe(true);
    expect(await isInAgentChainOfCommand(db, ctoId, engineerId)).toBe(false);
    expect(await isInAgentChainOfCommand(db, engineerId, peerId)).toBe(false);
    expect(await isInAgentChainOfCommand(db, engineerId, engineerId)).toBe(false);
    expect(await isInAgentChainOfCommand(db, engineerId, null)).toBe(false);
  });

  it("does not follow a reporting line into another company", async () => {
    const companyId = await seedCompany();
    const otherCompanyId = await seedCompany();
    const outsideManagerId = await seedAgent(otherCompanyId, "Outside manager", null);
    const engineerId = await seedAgent(companyId, "Engineer", outsideManagerId);

    expect(await isInAgentChainOfCommand(db, engineerId, outsideManagerId)).toBe(false);
  });

  it("terminates on a corrupted reporting-line cycle", async () => {
    const companyId = await seedCompany();
    const engineerId = await seedAgent(companyId, "Engineer", null);
    const managerId = await seedAgent(companyId, "Manager", engineerId);
    await db.update(agents).set({ reportsTo: managerId }).where(eq(agents.id, engineerId));
    const outsiderId = await seedAgent(companyId, "Outsider", null);

    expect(await isInAgentChainOfCommand(db, engineerId, managerId)).toBe(true);
    expect(await isInAgentChainOfCommand(db, engineerId, outsiderId)).toBe(false);
  });

  it("lets a manager or skip-level manager plan a report's filed finding back to that report", async () => {
    const companyId = await seedCompany();
    const vpId = await seedAgent(companyId, "VP", null);
    const ctoId = await seedAgent(companyId, "CTO", vpId);
    const engineerId = await seedAgent(companyId, "Engineer", ctoId);
    const findingId = await seedFinding(companyId, engineerId);

    // Without the delegating agent the guard still sees the filer's open ancestor.
    expect((await svc.findOpenAncestorCreatedByAgent(findingId, engineerId))?.id).toBe(findingId);
    expect(
      await svc.findOpenAncestorCreatedByAgent(findingId, engineerId, { delegatingAgentId: ctoId }),
    ).toBeNull();
    expect(
      await svc.findOpenAncestorCreatedByAgent(findingId, engineerId, { delegatingAgentId: vpId }),
    ).toBeNull();
  });

  it("still refuses the A→B→A bounce from a report or a peer", async () => {
    const companyId = await seedCompany();
    const managerId = await seedAgent(companyId, "Manager", null);
    const reportId = await seedAgent(companyId, "Report", managerId);
    const peerId = await seedAgent(companyId, "Peer", null);
    // The manager delegated this work; the report or a peer hands it back.
    const delegatedId = await seedFinding(companyId, managerId);

    const fromReport = await svc.findOpenAncestorCreatedByAgent(delegatedId, managerId, {
      delegatingAgentId: reportId,
    });
    expect(fromReport?.id).toBe(delegatedId);
    const fromPeer = await svc.findOpenAncestorCreatedByAgent(delegatedId, managerId, {
      delegatingAgentId: peerId,
    });
    expect(fromPeer?.id).toBe(delegatedId);
  });
});

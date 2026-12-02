import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog,
  agentInstructionHeads,
  agentInstructionRevisions,
  agentInstructionWorkingCopies,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  principalPermissionGrants,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentInstructionRevisionService } from "../services/agent-instruction-revisions.js";
import { agentInstructionsService, resolveManagedInstructionsRoot } from "../services/agent-instructions.js";
import {
  importExistingAgentInstructions,
  importUpdatedAgentInstructions,
  isInstructionRevisionRequired,
} from "../services/company-import-instructions.js";
import type { AuthorizationActor } from "../services/authorization.js";

describe("company import of existing agents' versioned instructions", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const previousHome = process.env.PAPERCLIP_HOME;
  let home: string;
  let companyId: string, agentId: string, userId: string, root: string;
  let actor: AuthorizationActor;
  const original = "# Verifier\n\nOld guidance.\n";
  const incoming = "# Verifier\n\nOld guidance.\n\n## Evidence without the board\n\nNew guidance.\n";

  beforeAll(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "company-import-instructions-")));
    process.env.PAPERCLIP_HOME = home;
    database = await startEmbeddedPostgresTestDatabase("company-import-instructions-db-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => {
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = previousHome;
    await database?.cleanup();
    if (home) await fs.rm(home, { recursive: true, force: true });
  });
  beforeEach(async () => {
    companyId = randomUUID(); agentId = randomUUID(); userId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Import tests", issuePrefix: randomUUID().slice(0, 8) });
    await db.insert(authUsers).values({ id: userId, name: "Importer", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    root = resolveManagedInstructionsRoot({ id: agentId, companyId, name: "Verifier", adapterConfig: {} });
    await db.insert(agents).values({ id: agentId, companyId, name: "Verifier",
      adapterConfig: { instructionsBundleMode: "managed", instructionsRootPath: root, instructionsEntryFile: "AGENTS.md" } });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, membershipRole: "operator" });
    await db.insert(principalPermissionGrants).values({ companyId, principalType: "user", principalId: userId, permissionKey: "agents:configure", scope: { agentIds: [agentId] } });
    actor = { type: "board", userId, source: "session" };
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, "AGENTS.md"), original);
    // A revision head, as left by an earlier canonical save.
    const bytes = Buffer.from(original);
    const [revision] = await db.insert(agentInstructionRevisions).values({ companyId, agentId, entryFile: "AGENTS.md",
      contentBase64: bytes.toString("base64"), contentHash: createHash("sha256").update(bytes).digest("hex"),
      byteLength: bytes.length, source: "board", actorUserId: userId }).returning();
    await db.insert(agentInstructionHeads).values({ companyId, agentId, entryFile: "AGENTS.md", revisionId: revision!.id });
  });
  const target = () => ({ companyId, agentId });
  const loadAgent = async () => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!;
  const saves = () => db.select().from(activityLog).where(and(eq(activityLog.entityId, agentId), eq(activityLog.action, "agent.files_updated")));

  it("commits a changed AGENTS.md as a new revision on the current head", async () => {
    const agent = await loadAgent();
    await expect(agentInstructionsService(db).materializeManagedBundle(agent, { "AGENTS.md": incoming }, { replaceExisting: true }))
      .rejects.toSatisfy(isInstructionRevisionRequired);
    const before = await agentInstructionRevisionService(db).readCurrent(target(), actor);
    const result = await importExistingAgentInstructions(db, { agent, files: { "AGENTS.md": incoming, "docs/NOTES.md": "notes" }, actor });
    expect(result).toMatchObject({ status: "applied", changed: true });
    const after = await agentInstructionRevisionService(db).readCurrent(target(), actor);
    expect(after?.content).toBe(incoming);
    expect(after?.revision.id).not.toBe(before?.revision.id);
    expect(result.status === "applied" && result.revisionId).toBe(after?.revision.id);
    expect(after?.revision.actorUserId).toBe(userId);
    const recorded = await saves();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ actorType: "user", actorId: userId, details: { path: "AGENTS.md", contentHash: after?.revision.contentHash } });
    expect(await fs.readFile(path.join(resolveManagedInstructionsRoot(agent), "docs/NOTES.md"), "utf8")).toBe("notes");
  });

  it("records no revision when the imported content is identical", async () => {
    const agent = await loadAgent();
    const before = await agentInstructionRevisionService(db).readCurrent(target(), actor);
    const result = await importExistingAgentInstructions(db, { agent, files: { "AGENTS.md": original }, actor });
    expect(result).toMatchObject({ status: "applied", changed: false, revisionId: before?.revision.id });
    expect(await saves()).toHaveLength(0);
    expect((await agentInstructionRevisionService(db).readCurrent(target(), actor))?.content).toBe(original);
  });

  it("skips when the head changes between read and commit", async () => {
    const agent = await loadAgent();
    const real = agentInstructionRevisionService(db);
    const racing: typeof real = {
      ...real,
      readCurrent: async (...args) => {
        const baseline = await real.readCurrent(...args);
        await real.commit({ ...target(), entryFile: "AGENTS.md", content: "concurrent edit", baseRevisionId: baseline!.revision.id, source: "board" }, actor);
        return baseline;
      },
    };
    const result = await importExistingAgentInstructions(db, { agent, files: { "AGENTS.md": incoming }, actor, revisions: racing });
    expect(result).toMatchObject({ status: "skipped" });
    expect(result.status === "skipped" && result.reason).toContain("INSTRUCTION_REVISION_CONFLICT");
    expect((await real.readCurrent(target(), actor))?.content).toBe("concurrent edit");
  });

  it("skips while a run holds an unsettled local working copy", async () => {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", responsibleUserId: userId });
    await db.insert(agentInstructionWorkingCopies).values({ runId, companyId, agentId, responsibleUserId: userId, entryFile: "AGENTS.md",
      baseHash: "sha256:x", localRoot: "/tmp/copy", executionRoot: "/tmp/copy", location: "local", state: "prepared" });
    const result = await importExistingAgentInstructions(db, { agent: await loadAgent(), files: { "AGENTS.md": incoming }, actor });
    expect(result).toMatchObject({ status: "skipped", reason: expect.stringContaining("unsettled local working copy") });
    expect((await agentInstructionRevisionService(db).readCurrent(target(), actor))?.content).toBe(original);
    expect(await saves()).toHaveLength(0);
  });

  describe("the import's update step (importUpdatedAgentInstructions)", () => {
    type Row = typeof agents.$inferSelect & { adapterConfig: Record<string, unknown> };
    const updateAgent = async (id: string, patch: { adapterConfig: Record<string, unknown> }) =>
      ((await db.update(agents).set(patch).where(eq(agents.id, id)).returning())[0] ?? null) as Row | null;
    // The import's agent update writes the package's adapter config, which
    // never carries an instructions binding.
    async function importedUpdate() {
      const existing = await loadAgent() as Row;
      const updated = (await updateAgent(agentId, { adapterConfig: { model: "imported" } }))!;
      return { existing, updated };
    }
    const step = (agent: Row, existing: Row, warnings: string[]) => importUpdatedAgentInstructions(db,
      { instructions: agentInstructionsService(db), updateAgent },
      { agent, existing, files: { "AGENTS.md": incoming }, slug: "verifier", actor, actorUserId: userId, warnings });

    it("commits a versioned entry as a revision and keeps the managed binding", async () => {
      const { existing, updated } = await importedUpdate();
      const warnings: string[] = [];
      const result = await step(updated, existing, warnings);
      expect(result.outcome).toBeUndefined();
      expect(warnings).toEqual([]);
      expect(result.agent.adapterConfig).toMatchObject({ model: "imported", instructionsBundleMode: "managed", instructionsRootPath: root });
      expect((await loadAgent()).adapterConfig).toMatchObject({ instructionsBundleMode: "managed", instructionsRootPath: root });
      expect((await agentInstructionRevisionService(db).readCurrent(target(), actor))?.content).toBe(incoming);
      expect(await saves()).toHaveLength(1);
    });

    it("reports the agent skipped, still bound, when the revision write is refused", async () => {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", responsibleUserId: userId });
      await db.insert(agentInstructionWorkingCopies).values({ runId, companyId, agentId, responsibleUserId: userId, entryFile: "AGENTS.md",
        baseHash: "sha256:x", localRoot: "/tmp/copy", executionRoot: "/tmp/copy", location: "local", state: "prepared" });
      const { existing, updated } = await importedUpdate();
      const warnings: string[] = [];
      const result = await step(updated, existing, warnings);
      expect(result.outcome).toEqual({ action: "skipped", reason: expect.stringContaining("Instructions were not updated: A run has an unsettled") });
      expect(warnings).toEqual([expect.stringContaining("Skipped instructions update for verifier")]);
      expect((await loadAgent()).adapterConfig).toMatchObject({ model: "imported", instructionsBundleMode: "managed", instructionsRootPath: root });
      expect((await agentInstructionRevisionService(db).readCurrent(target(), actor))?.content).toBe(original);
    });

    it("replaces an unversioned bundle as before, without a revision", async () => {
      await db.delete(agentInstructionHeads).where(eq(agentInstructionHeads.agentId, agentId));
      await db.delete(agentInstructionRevisions).where(eq(agentInstructionRevisions.agentId, agentId));
      const { existing, updated } = await importedUpdate();
      const warnings: string[] = [];
      const result = await step(updated, existing, warnings);
      expect(result.outcome).toBeUndefined();
      expect(warnings).toEqual([]);
      expect(result.agent.adapterConfig).toMatchObject({ instructionsBundleMode: "managed", instructionsEntryFile: "AGENTS.md" });
      expect(await fs.readFile(path.join(root, "AGENTS.md"), "utf8")).toBe(incoming);
      expect(await db.select().from(agentInstructionRevisions).where(eq(agentInstructionRevisions.agentId, agentId))).toHaveLength(0);
    });
  });
});

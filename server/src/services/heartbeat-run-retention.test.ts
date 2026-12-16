import { randomBytes, randomUUID } from "node:crypto";
import { agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createFullDatabaseResponseCapture,
  installDatabaseResponseCapture,
} from "../__tests__/helpers/full-database-response-capture.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import {
  EXCERPT_TAIL_CHARS,
  RUN_PAYLOAD_RETENTION_MARKER,
  heartbeatRunRetentionService,
  slimRunContextSnapshot,
  slimRunPayload,
} from "./heartbeat-run-retention.js";
import { heartbeatService } from "./heartbeat.js";

const DAY = 24 * 60 * 60 * 1000;
const bulk = (bytes: number) => randomBytes(bytes).toString("base64");

function wideContext(issueId: string, commentId: string) {
  return {
    issueId,
    taskId: issueId,
    wakeReason: "issue_commented",
    wakeCommentIds: [commentId],
    skillVersions: { paperclip: "v1" },
    paperclipTaskMarkdown: bulk(8000),
    paperclipFreshSessionHandoffMarkdown: bulk(8000),
    paperclipIssue: { id: issueId, identifier: "RET-1", title: "Retention", description: bulk(4000) },
    paperclipEnvironment: { id: randomUUID(), driver: "local", workspaceRealization: { metadata: { blob: bulk(4000) } } },
    paperclipWake: {
      reason: "issue_commented",
      commentIds: [commentId],
      messages: [{ id: commentId, body: bulk(4000) }],
      issue: { id: issueId, description: bulk(4000) },
    },
    executionContinuation: {
      companyId: randomUUID(),
      issueId,
      objective: bulk(4000),
      objectiveSource: { kind: "description", id: issueId },
      messages: [{ id: commentId, body: bulk(2000) }],
    },
  };
}

describe("heartbeat run payload slimming", () => {
  it("keeps IDs and short fields of large context values and drops rendered prompt text", () => {
    const issueId = randomUUID(), commentId = randomUUID();
    const slim = slimRunContextSnapshot(wideContext(issueId, commentId))!;
    expect(slim).toMatchObject({
      issueId, taskId: issueId, wakeReason: "issue_commented", wakeCommentIds: [commentId],
      skillVersions: { paperclip: "v1" },
      paperclipIssue: { id: issueId, identifier: "RET-1", title: "Retention" },
      paperclipEnvironment: { driver: "local" },
      paperclipWake: { reason: "issue_commented", commentIds: [commentId], messages: [{ id: commentId }], issue: { id: issueId } },
      executionContinuation: { issueId, objectiveSource: { kind: "description", id: issueId }, messages: [{ id: commentId }] },
    });
    expect(slim).not.toHaveProperty("paperclipTaskMarkdown");
    expect(slim).not.toHaveProperty("paperclipFreshSessionHandoffMarkdown");
    expect(slim.paperclipIssue).not.toHaveProperty("description");
    expect(JSON.stringify(slim).length).toBeLessThan(2048);
  });

  it("is idempotent once a row carries the retention marker", () => {
    const now = new Date();
    const first = slimRunPayload({
      contextSnapshot: wideContext(randomUUID(), randomUUID()),
      stdoutExcerpt: bulk(32 * 1024), stderrExcerpt: null,
      resultJson: { summary: "done", stdout: bulk(8000), stderr: "x" },
    }, now)!;
    expect(first.stdoutExcerpt).toHaveLength(EXCERPT_TAIL_CHARS);
    expect(first.resultJson).toEqual({ summary: "done" });
    expect(first.contextSnapshot![RUN_PAYLOAD_RETENTION_MARKER]).toEqual({ version: 1, slimmedAt: now.toISOString() });
    expect(slimRunPayload(first, new Date(now.getTime() + 1000))).toBeNull();
    // A picked row that is already small still gets the marker, once.
    const marked = slimRunPayload({
      contextSnapshot: { issueId: randomUUID() }, stdoutExcerpt: "ok", stderrExcerpt: null, resultJson: { summary: "x" },
    }, now)!;
    expect(marked).toMatchObject({ stdoutExcerpt: "ok", resultJson: { summary: "x" } });
    expect(marked.contextSnapshot).toHaveProperty(RUN_PAYLOAD_RETENTION_MARKER);
    expect(slimRunPayload(marked, now)).toBeNull();
  });
});

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("heartbeat run payload retention", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("heartbeat-run-retention-");
    db = createDb(database.connectionString);
    const [company] = await db.insert(companies).values({ name: "Run retention fixture", issuePrefix: "RET" }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Retention agent", adapterType: "process" }).returning();
    companyId = company.id;
    agentId = agent.id;
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function insertRun(input: { issueId: string; status: string; finishedDaysAgo: number | null; createdDaysAgo: number }) {
    const now = Date.now();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId, scopeKind: "issue", issueId: input.issueId, status: input.status,
      createdAt: new Date(now - input.createdDaysAgo * DAY),
      finishedAt: input.finishedDaysAgo === null ? null : new Date(now - input.finishedDaysAgo * DAY),
      contextSnapshot: wideContext(input.issueId, randomUUID()),
      stdoutExcerpt: bulk(32 * 1024), stderrExcerpt: bulk(8 * 1024),
      resultJson: { summary: "finished", stdout: bulk(8 * 1024) },
      usageJson: { inputTokens: 10 },
    }).returning();
    return run;
  }

  const read = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0];

  it("slims superseded finished runs older than the window and nothing else", async () => {
    const [openIssue] = await db.insert(issues).values({ companyId, title: "Open", status: "in_progress" }).returning();
    const [closedIssue] = await db.insert(issues).values({ companyId, title: "Closed", status: "done" }).returning();
    const old = await insertRun({ issueId: openIssue.id, status: "succeeded", finishedDaysAgo: 10, createdDaysAgo: 10 });
    const recent = await insertRun({ issueId: openIssue.id, status: "failed", finishedDaysAgo: 1, createdDaysAgo: 1 });
    const running = await insertRun({ issueId: openIssue.id, status: "running", finishedDaysAgo: null, createdDaysAgo: 0 });
    const latestOfClosed = await insertRun({ issueId: closedIssue.id, status: "succeeded", finishedDaysAgo: 9, createdDaysAgo: 9 });
    const [lonelyIssue] = await db.insert(issues).values({ companyId, title: "Dormant", status: "todo" }).returning();
    const latestOfOpen = await insertRun({ issueId: lonelyIssue.id, status: "succeeded", finishedDaysAgo: 9, createdDaysAgo: 9 });

    const service = heartbeatRunRetentionService(db, { retentionDays: 7 });
    const result = await service.sweep();
    expect(result).toMatchObject({ slimmed: 2, cursor: null });

    for (const id of [old.id, latestOfClosed.id]) {
      const row = await read(id);
      expect(row.stdoutExcerpt).toHaveLength(EXCERPT_TAIL_CHARS);
      expect(row.stderrExcerpt).toHaveLength(EXCERPT_TAIL_CHARS);
      expect(row.resultJson).toEqual({ summary: "finished" });
      expect(row.usageJson).toEqual({ inputTokens: 10 });
      expect(row.contextSnapshot).not.toHaveProperty("paperclipTaskMarkdown");
      expect(row.contextSnapshot).toMatchObject({ issueId: row.issueId, wakeReason: "issue_commented" });
      expect(JSON.stringify(row.contextSnapshot).length).toBeLessThan(4096);
    }
    for (const kept of [recent, running, latestOfOpen]) expect(await read(kept.id)).toEqual(kept);

    // A second sweep finds nothing left to slim and rewrites nothing.
    const slimmedOld = await read(old.id);
    expect(await service.sweep()).toMatchObject({ checked: 0, slimmed: 0, cursor: null });
    expect(await read(old.id)).toEqual(slimmedOld);
  });

  it("does not read a slimmed row again when it stays large", async () => {
    const [issue] = await db.insert(issues).values({ companyId, title: "Large receipts", status: "done" }).returning();
    const wakeCommentIds = Array.from({ length: 400 }, () => randomUUID());
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId, scopeKind: "issue", issueId: issue.id, status: "succeeded",
      createdAt: new Date(Date.now() - 20 * DAY), finishedAt: new Date(Date.now() - 20 * DAY),
      contextSnapshot: { issueId: issue.id, wakeCommentIds }, stdoutExcerpt: "short",
    }).returning();
    const service = heartbeatRunRetentionService(db, { retentionDays: 7 });
    expect(await service.sweep()).toMatchObject({ slimmed: 1, cursor: null });
    const slimmed = await read(run.id);
    expect(slimmed.contextSnapshot).toMatchObject({ issueId: issue.id, wakeCommentIds });
    expect(slimmed.contextSnapshot).toHaveProperty(RUN_PAYLOAD_RETENTION_MARKER);
    expect(await service.sweep()).toMatchObject({ checked: 0, slimmed: 0 });
    expect(await read(run.id)).toEqual(slimmed);
  });

  it("lists runs without reading the wide payload columns", async () => {
    const [issue] = await db.insert(issues).values({ companyId, title: "Listed", status: "todo" }).returning();
    const run = await insertRun({ issueId: issue.id, status: "running", finishedDaysAgo: null, createdDaysAgo: 0 });
    const events: Array<Record<string, unknown>> = [];
    const now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(db, { heartbeatRuns }, capture);
    const listed = await heartbeatService(db).list(companyId, agentId, 5);
    capture.flush();
    const row = listed.find(entry => entry.id === run.id)!;
    expect(row).toBeDefined();
    expect((row as { stdoutExcerpt?: unknown }).stdoutExcerpt ?? null).toBeNull();
    expect((row as { stderrExcerpt?: unknown }).stderrExcerpt ?? null).toBeNull();
    expect(row.contextSnapshot).toMatchObject({ issueId: issue.id });
    expect(row.contextSnapshot).not.toHaveProperty("paperclipWake");
    const summary = events.find(event => event.event === "paperclip.test_db_response_capture.summary.v1")!;
    expect(summary.completedQueries).toBeGreaterThanOrEqual(1);
    expect(summary.responseValueBytes).toBeLessThan(16 * 1024);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(run.stdoutExcerpt!.slice(0, 64));
    expect(serialized).not.toContain((run.contextSnapshot!.paperclipTaskMarkdown as string).slice(0, 64));
  });
});

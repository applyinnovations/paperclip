import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  assets,
  companies,
  createDb,
  issueAttachments,
  issueComments,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import * as storageModule from "../storage/index.js";
import { createStorageService } from "../storage/service.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import type { StorageService } from "../storage/types.js";
import { MAX_ATTACHMENT_BYTES } from "../attachment-types.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres plugin attachment write tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function createEventBusStub() {
  return {
    forPlugin() {
      return { emit: async () => {}, subscribe: () => {} };
    },
  } as any;
}

function issuePrefix(id: string) {
  return `T${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
}

// 1x1 transparent PNG and a minimal JPEG header: the host does not sniff
// content, so these only need to be non-empty bytes of the declared type.
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

describeEmbeddedPostgres("plugin issues.createAttachment (issue.attachments.write)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let root = "";
  let storage!: StorageService;
  const pluginId = randomUUID();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-attachments-write-");
    db = createDb(tempDb.connectionString);
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-plugin-attachments-write-"));
    storage = createStorageService(createLocalDiskStorageProvider(path.join(root, "objects")));
    vi.spyOn(storageModule, "getStorageService").mockReturnValue(storage);
  }, 30_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueAttachments);
    await db.delete(assets);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(companies);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
    await tempDb?.cleanup();
  });

  async function seedCompanyWithIssue() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: issuePrefix(companyId),
      requireBoardApprovalForNewAgents: false,
    });
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Feedback", status: "todo", priority: "medium" });
    return { companyId, issueId };
  }

  function services() {
    return buildHostServices(db, pluginId, "paperclip.attachments-test", createEventBusStub());
  }

  async function countRows(companyId: string) {
    const [attachmentRows, assetRows] = await Promise.all([
      db.select().from(issueAttachments).where(eq(issueAttachments.companyId, companyId)),
      db.select().from(assets).where(eq(assets.companyId, companyId)),
    ]);
    return { attachments: attachmentRows.length, assets: assetRows.length };
  }

  it.each([
    { filename: "screenshot.png", contentType: "image/png", bytes: PNG_BYTES },
    { filename: "photo.jpg", contentType: "image/jpeg", bytes: JPEG_BYTES },
    { filename: "feedback.txt", contentType: "text/plain", bytes: Buffer.from("crashed on launch\n") },
  ])("stores a $contentType upload, lists it and audit-logs it as the plugin", async ({ filename, contentType, bytes }) => {
    const { companyId, issueId } = await seedCompanyWithIssue();
    const host = services();

    const created = await host.issues.createAttachment({
      issueId,
      companyId,
      filename,
      contentType,
      contentBase64: bytes.toString("base64"),
    });
    expect(created).toMatchObject({
      issueId,
      companyId,
      contentType,
      byteSize: bytes.length,
      originalFilename: filename,
      createdByAgentId: null,
      createdByUserId: null,
      contentPath: `/api/attachments/${created.id}/content`,
    });
    expect(created).not.toHaveProperty("artifactWorkProductId");

    const listed = await host.issues.listAttachments({ issueId, companyId });
    expect(listed.map((row) => row.id)).toEqual([created.id]);

    // Bytes round-trip through the configured attachment storage.
    const content = await host.issues.getAttachmentContent({ attachmentId: created.id, companyId });
    expect(content?.contentBase64).toBe(bytes.toString("base64"));

    const [entry] = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "issue.attachment_added")));
    expect(entry).toMatchObject({ actorType: "plugin", actorId: pluginId, entityType: "issue", entityId: issueId });
    expect(entry?.details).toMatchObject({ attachmentId: created.id, contentType, byteSize: bytes.length });
  });

  it("attaches to a comment on the same issue", async () => {
    const { companyId, issueId } = await seedCompanyWithIssue();
    const commentId = randomUUID();
    await db.insert(issueComments).values({ id: commentId, companyId, issueId, body: "see attached" });
    const created = await services().issues.createAttachment({
      issueId,
      companyId,
      filename: "a.txt",
      contentType: "text/plain",
      contentBase64: Buffer.from("a").toString("base64"),
      issueCommentId: commentId,
    });
    expect(created.issueCommentId).toBe(commentId);
  });

  describe("rejections write nothing", () => {
    it.each([
      { name: "a disallowed MIME type", contentType: "application/x-msdownload", contentBase64: Buffer.from("MZ").toString("base64"), error: "is not allowed" },
      { name: "SVG", contentType: "image/svg+xml", contentBase64: Buffer.from("<svg/>").toString("base64"), error: "is not allowed" },
      { name: "an empty payload", contentType: "text/plain", contentBase64: "", error: "Attachment is empty" },
      { name: "non-base64 content", contentType: "text/plain", contentBase64: "not base64!", error: "base64" },
      {
        name: "a payload over MAX_ATTACHMENT_BYTES",
        contentType: "image/png",
        contentBase64: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1).toString("base64"),
        error: "larger than the",
      },
    ])("rejects $name before writing storage or the database", async ({ contentType, contentBase64, error }) => {
      const { companyId, issueId } = await seedCompanyWithIssue();
      const putFile = vi.spyOn(storage, "putFile");
      await expect(
        services().issues.createAttachment({ issueId, companyId, filename: "x", contentType, contentBase64 }),
      ).rejects.toThrow(error);
      expect(putFile).not.toHaveBeenCalled();
      expect(await countRows(companyId)).toEqual({ attachments: 0, assets: 0 });
      putFile.mockRestore();
    });

    it("accepts a payload of exactly MAX_ATTACHMENT_BYTES", async () => {
      const { companyId, issueId } = await seedCompanyWithIssue();
      const created = await services().issues.createAttachment({
        issueId,
        companyId,
        filename: "max.txt",
        contentType: "text/plain",
        contentBase64: Buffer.alloc(MAX_ATTACHMENT_BYTES, 0x61).toString("base64"),
      });
      expect(created.byteSize).toBe(MAX_ATTACHMENT_BYTES);
    });

    it("rejects cross-company and unknown issue ids with the same error", async () => {
      const { companyId } = await seedCompanyWithIssue();
      const other = await seedCompanyWithIssue();
      const putFile = vi.spyOn(storage, "putFile");
      const input = {
        companyId,
        filename: "a.txt",
        contentType: "text/plain",
        contentBase64: Buffer.from("a").toString("base64"),
      };
      await expect(
        services().issues.createAttachment({ ...input, issueId: other.issueId }),
      ).rejects.toThrow(/^Issue not found$/);
      await expect(
        services().issues.createAttachment({ ...input, issueId: randomUUID() }),
      ).rejects.toThrow(/^Issue not found$/);
      expect(putFile).not.toHaveBeenCalled();
      expect(await countRows(other.companyId)).toEqual({ attachments: 0, assets: 0 });
      putFile.mockRestore();
    });

    it("rejects a private issue the plugin cannot read with the same error", async () => {
      const previousMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
      process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
      try {
        const { companyId } = await seedCompanyWithIssue();
        const privateIssueId = randomUUID();
        await db.insert(issues).values({
          id: privateIssueId, companyId, title: "Private", status: "todo", priority: "medium", visibility: "private",
        });
        await expect(
          services().issues.createAttachment({
            issueId: privateIssueId,
            companyId,
            filename: "a.txt",
            contentType: "text/plain",
            contentBase64: Buffer.from("a").toString("base64"),
          }),
        ).rejects.toThrow(/^Issue not found$/);
        expect(await countRows(companyId)).toEqual({ attachments: 0, assets: 0 });
      } finally {
        if (previousMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
        else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousMode;
      }
    });

    it("rejects a comment from another issue or company without writing", async () => {
      const { companyId, issueId } = await seedCompanyWithIssue();
      const other = await seedCompanyWithIssue();
      const foreignCommentId = randomUUID();
      await db.insert(issueComments).values({
        id: foreignCommentId,
        companyId: other.companyId,
        issueId: other.issueId,
        body: "theirs",
      });
      const putFile = vi.spyOn(storage, "putFile");
      for (const issueCommentId of [foreignCommentId, randomUUID()]) {
        await expect(
          services().issues.createAttachment({
            issueId,
            companyId,
            filename: "a.txt",
            contentType: "text/plain",
            contentBase64: Buffer.from("a").toString("base64"),
            issueCommentId,
          }),
        ).rejects.toThrow(/^Issue comment not found$/);
      }
      expect(putFile).not.toHaveBeenCalled();
      expect(await countRows(companyId)).toEqual({ attachments: 0, assets: 0 });
      putFile.mockRestore();
    });
  });
});

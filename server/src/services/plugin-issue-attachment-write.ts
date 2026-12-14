/**
 * Host implementation of the plugin `issues.createAttachment` RPC
 * (`issue.attachments.write` capability).
 *
 * `buildHostServices` owns the plugin-scoped helpers (company scoping, issue
 * privacy, activity attribution); it passes them in and this module does the
 * rest. It reuses the attachment path the HTTP upload route uses: the
 * content-type allowlist, the single `MAX_ATTACHMENT_BYTES` ceiling, the
 * configured storage service and `issueService.createAttachment`.
 */
import type { HostServices } from "@paperclipai/plugin-sdk";
import {
  formatAttachmentSize,
  isAllowedContentType,
  MAX_ATTACHMENT_BYTES,
  normalizeUploadAttachmentContentType,
} from "../attachment-types.js";
import { HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import type { StorageService } from "../storage/types.js";
import type { issueService } from "./issues.js";

type CreateAttachmentParams = Parameters<HostServices["issues"]["createAttachment"]>[0];
type CreateAttachmentResult = Awaited<ReturnType<HostServices["issues"]["createAttachment"]>>;
type IssueService = ReturnType<typeof issueService>;
type HostIssue = NonNullable<Awaited<ReturnType<IssueService["getById"]>>>;

export interface PluginIssueAttachmentWriteDeps {
  pluginKey: string;
  issues: Pick<IssueService, "getById" | "getComment" | "createAttachment">;
  storage: Pick<StorageService, "putFile" | "deleteObject">;
  ensureCompanyId: (companyId?: string) => string;
  ensurePluginAvailableForCompany: (companyId: string) => Promise<void>;
  /** True when the issue exists, is in `companyId` and the plugin may read it. */
  canWriteToIssue: (issue: HostIssue | null | undefined, companyId: string) => Promise<boolean>;
  logPluginActivity: (input: {
    companyId: string;
    action: string;
    entityType: string;
    entityId: string;
    details?: Record<string, unknown> | null;
  }) => Promise<void>;
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

export async function createPluginIssueAttachment(
  deps: PluginIssueAttachmentWriteDeps,
  params: CreateAttachmentParams,
): Promise<CreateAttachmentResult> {
  const { issues, storage } = deps;
  const companyId = deps.ensureCompanyId(params.companyId);
  await deps.ensurePluginAvailableForCompany(companyId);

  // Unknown, cross-company and unreadable (private) issue ids are
  // deliberately indistinguishable to the plugin: all three throw the same
  // error before anything is decoded or stored.
  const issue = await issues.getById(params.issueId);
  if (!issue || !(await deps.canWriteToIssue(issue, companyId))) {
    throw new Error("Issue not found");
  }

  const filename = typeof params.filename === "string" ? params.filename.trim() : "";
  if (!filename) throw new Error("Attachment filename is required");
  const contentType = normalizeUploadAttachmentContentType({
    contentType: params.contentType,
    originalFilename: filename,
    isAllowedContentType,
  });
  if (!isAllowedContentType(contentType)) {
    throw new Error(`Attachment content type "${contentType}" is not allowed`);
  }

  // Same single ceiling as every other attachment upload path. Check the
  // encoded length first so an oversized payload is refused without decoding
  // it into memory.
  const tooLarge = () =>
    new Error(`Attachment is larger than the ${formatAttachmentSize(MAX_ATTACHMENT_BYTES)} limit`);
  const encoded = typeof params.contentBase64 === "string" ? params.contentBase64 : "";
  if (encoded.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4) throw tooLarge();
  if (!BASE64_PATTERN.test(encoded) || encoded.length % 4 !== 0) {
    throw new Error("Attachment content must be base64-encoded");
  }
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length <= 0) throw new Error("Attachment is empty");
  if (bytes.length > MAX_ATTACHMENT_BYTES) throw tooLarge();

  const issueCommentId = params.issueCommentId ?? null;
  if (issueCommentId) {
    const comment = await issues.getComment(issueCommentId).catch(() => null);
    if (!comment || comment.companyId !== companyId || comment.issueId !== issue.id) {
      throw new Error("Issue comment not found");
    }
  }

  const stored = await storage.putFile({
    companyId,
    namespace: `issues/${issue.id}`,
    originalFilename: filename,
    contentType,
    body: bytes,
  });

  let attachment: Awaited<ReturnType<IssueService["createAttachment"]>>;
  try {
    attachment = await issues.createAttachment({
      issueId: issue.id,
      issueCommentId,
      provider: stored.provider,
      objectKey: stored.objectKey,
      contentType: stored.contentType,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      originalFilename: stored.originalFilename,
      createdByAgentId: null,
      createdByUserId: null,
      createdByRunId: null,
    });
  } catch (err) {
    // Only a known 4xx rejection definitely rolled back the registration; an
    // ambiguous database error may have committed, so the stored object is
    // kept in that case (matches the HTTP upload route).
    if (err instanceof HttpError && err.status >= 400 && err.status < 500) {
      await storage.deleteObject(companyId, stored.objectKey).catch((cleanupErr) => {
        logger.warn(
          { cleanupErr, companyId, issueId: issue.id, pluginKey: deps.pluginKey },
          "failed to remove stored object after plugin attachment registration was rejected",
        );
      });
    }
    throw err;
  }

  await deps.logPluginActivity({
    companyId,
    action: "issue.attachment_added",
    entityType: "issue",
    entityId: issue.id,
    details: {
      identifier: issue.identifier,
      attachmentId: attachment.id,
      originalFilename: attachment.originalFilename,
      contentType: attachment.contentType,
      byteSize: attachment.byteSize,
    },
  });

  const { artifactWorkProductId: _artifactWorkProductId, ...created } = attachment;
  return { ...created, contentPath: `/api/attachments/${created.id}/content` } as CreateAttachmentResult;
}

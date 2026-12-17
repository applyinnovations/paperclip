/**
 * In-memory `ctx.issues.createAttachment` for the plugin test harness
 * (`createTestHarness`). The harness checks the capability and passes its
 * issue and attachment maps; this records the attachment the way the host
 * would, without the host's content-type and size checks.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Issue as SharedIssue, IssueAttachment } from "@paperclipai/shared";
import type { PluginIssue, PluginIssueAttachmentCreateInput } from "./types.js";

export interface TestHarnessIssueAttachmentState {
  issues: Map<string, SharedIssue | PluginIssue>;
  issueAttachments: Map<string, IssueAttachment[]>;
  attachmentContentById: Map<string, string>;
}

export function createTestHarnessIssueAttachment(
  state: TestHarnessIssueAttachmentState,
  issueId: string,
  input: PluginIssueAttachmentCreateInput,
  companyId: string,
): IssueAttachment {
  const issue = state.issues.get(issueId);
  if (!issue || issue.companyId !== companyId) {
    throw new Error("Issue not found");
  }
  const bytes = Buffer.from(input.contentBase64, "base64");
  if (bytes.length === 0) throw new Error("Attachment is empty");
  const now = new Date();
  const attachmentId = randomUUID();
  const attachment: IssueAttachment = {
    id: attachmentId,
    companyId,
    issueId,
    issueCommentId: input.issueCommentId ?? null,
    originatingRunId: null,
    assetId: randomUUID(),
    provider: "test",
    objectKey: `issues/${issueId}/${attachmentId}`,
    contentType: input.contentType,
    byteSize: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    originalFilename: input.filename,
    createdByAgentId: null,
    createdByUserId: null,
    createdAt: now,
    updatedAt: now,
    contentPath: `/api/attachments/${attachmentId}/content`,
  };
  const list = state.issueAttachments.get(issueId) ?? [];
  list.push(attachment);
  state.issueAttachments.set(issueId, list);
  state.attachmentContentById.set(attachmentId, bytes.toString("base64"));
  return attachment;
}

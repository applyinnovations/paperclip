import { describe, expect, it } from "vitest";

import { createTestHarness } from "../src/testing.js";
import type { PaperclipPluginManifestV1 } from "../src/types.js";

function manifestWith(capabilities: PaperclipPluginManifestV1["capabilities"]) {
  return {
    id: "paperclip.test-attachments",
    apiVersion: 1,
    version: "1.0.0",
    displayName: "Test Attachments",
    description: "Test plugin",
    author: "Paperclip",
    categories: ["automation"],
    capabilities,
    entrypoints: { worker: "./worker.js" },
  } satisfies PaperclipPluginManifestV1;
}

const input = {
  filename: "note.txt",
  contentType: "text/plain",
  contentBase64: Buffer.from("hello").toString("base64"),
};

describe("createTestHarness ctx.issues.createAttachment", () => {
  it("requires issue.attachments.write", async () => {
    const harness = createTestHarness({ manifest: manifestWith(["issue.attachments.read"]) });
    await expect(harness.ctx.issues.createAttachment("issue-1", input, "company-1")).rejects.toThrow(
      "issue.attachments.write",
    );
  });

  it("stores the attachment so it is listed and readable", async () => {
    const harness = createTestHarness({
      manifest: manifestWith(["issue.attachments.read", "issue.attachments.write"]),
    });
    harness.seed({ issues: [{ id: "issue-1", companyId: "company-1", title: "Issue" } as never] });

    const created = await harness.ctx.issues.createAttachment("issue-1", input, "company-1");
    expect(created).toMatchObject({ issueId: "issue-1", companyId: "company-1", byteSize: 5, originalFilename: "note.txt" });
    expect(await harness.ctx.issues.listAttachments("issue-1", "company-1")).toEqual([created]);
    const content = await harness.ctx.issues.getAttachmentContent(created.id, "company-1");
    expect(content?.contentBase64).toBe(input.contentBase64);

    await expect(harness.ctx.issues.createAttachment("issue-1", input, "company-2")).rejects.toThrow(
      "Issue not found",
    );
  });
});

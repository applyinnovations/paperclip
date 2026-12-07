import { describe, expect, it, vi } from "vitest";

import type { HostServices } from "../src/host-client-factory.js";
import {
  CapabilityDeniedError,
  createHostClientHandlers,
  InvocationScopeDeniedError,
} from "../src/host-client-factory.js";

describe("createHostClientHandlers capability gating for issues.createAttachment", () => {
  const context = { invocationScope: { companyId: "company-a" } };
  const params = {
    issueId: "issue-a",
    companyId: "company-a",
    filename: "note.txt",
    contentType: "text/plain",
    contentBase64: Buffer.from("hello").toString("base64"),
  };

  it("denies issues.createAttachment without issue.attachments.write", async () => {
    const createAttachment = vi.fn(async () => ({ id: "att-1" }));
    const services = { issues: { createAttachment } } as unknown as HostServices;
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      // A read grant must not confer the ability to write.
      capabilities: ["issue.attachments.read"],
      services,
    });
    await expect(handlers["issues.createAttachment"](params, context)).rejects.toBeInstanceOf(CapabilityDeniedError);
    expect(createAttachment).not.toHaveBeenCalled();
  });

  it("allows issues.createAttachment with issue.attachments.write", async () => {
    const createAttachment = vi.fn(async () => ({ id: "att-1" }));
    const services = { issues: { createAttachment } } as unknown as HostServices;
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["issue.attachments.write"],
      services,
    });
    await expect(handlers["issues.createAttachment"](params, context)).resolves.toEqual({ id: "att-1" });
    expect(createAttachment).toHaveBeenCalledOnce();
  });

  it("rejects issues.createAttachment outside the invocation company", async () => {
    const createAttachment = vi.fn(async () => ({ id: "att-1" }));
    const services = { issues: { createAttachment } } as unknown as HostServices;
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["issue.attachments.write"],
      services,
    });
    await expect(
      handlers["issues.createAttachment"]({ ...params, companyId: "company-b" }, context),
    ).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    expect(createAttachment).not.toHaveBeenCalled();
  });
});

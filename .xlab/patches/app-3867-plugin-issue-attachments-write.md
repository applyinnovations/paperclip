# Plugin `issue.attachments.write` capability: `ctx.issues.createAttachment` uploads base64 bytes to an issue

- Branch: `APP-3867-build-add-generic-issue-attachments-write-plugin-capability-in-applyinnovations-paperclip` ([#317](https://github.com/applyinnovations/paperclip/pull/317))
- Upstream status: Not yet offered; generic, to be offered upstream after merge
- Disposition: upstream-pr

The host method reuses the existing attachment path end to end: `isAllowedContentType` / `normalizeUploadAttachmentContentType` (`PAPERCLIP_ALLOWED_ATTACHMENT_TYPES`), the single `MAX_ATTACHMENT_BYTES` ceiling (`PAPERCLIP_ATTACHMENT_MAX_BYTES`), the storage service `putFile`, `issueService.createAttachment`, and the same orphan-object cleanup on a 4xx registration rejection as the HTTP upload route. Every validation (issue in company and readable, filename, content type, base64 shape, size, comment on the same issue) runs before storage or the database is written. Unknown, cross-company and private-unreadable issue ids all throw `Issue not found`. The write is logged as `issue.attachment_added` with `actorType: "plugin"`. Nothing in it is xlab-specific.

**Where it lives.** The behaviour is in new files:

- `server/src/services/plugin-issue-attachment-write.ts`: the host implementation (`createPluginIssueAttachment`), tested in the new `server/src/__tests__/plugin-issue-attachments-write.test.ts`.
- `packages/plugins/sdk/src/testing-issue-attachments.ts`: the test-harness implementation, tested in the new `packages/plugins/sdk/tests/testing-issue-attachments.test.ts`.
- `packages/plugins/sdk/tests/host-client-factory-issue-attachments.test.ts`: capability and company-scope gating of the RPC.

No upstream test file is edited, and no upstream import block is edited.

**Remaining inline lines (keep-minimal rationale).** The rest are entries in upstream registries. A new plugin RPC method and capability have no other place to be declared, so each entry stays inline and is kept as small as it can be:

- `server/src/services/plugin-host-services.ts`: one 7-line `issues.createAttachment` method appended after `getAttachmentContent` inside `buildHostServices`. It loads the new module with a dynamic `import()` and passes in the plugin-scoped helpers (`ensureCompanyId`, `ensurePluginAvailableForCompany`, `inCompany` + `pluginCanReadIssue`, `logPluginActivity`, `issues`, `getStorageService()`). These helpers are closures inside `buildHostServices`, and the `issues` host-service object is the only place the RPC can be bound, so the adapter cannot move out.
- `packages/plugins/sdk/src/testing.ts`: one 5-line `createAttachment` method in the harness's `issues` client inside `createTestHarness`. It checks the capability and calls the new module through a dynamic `import()` with the harness's in-memory maps, which are closures inside `createTestHarness`.
- `packages/plugins/sdk/src/worker-rpc-host.ts`: one `createAttachment` method in the worker's `ctx.issues` object, which forwards to `callHost("issues.createAttachment", …)`. The parameter type is an inline `import("./types.js")` type, so the import block is not edited. Every worker-side client method is declared in this object.
- `packages/plugins/sdk/src/host-client-factory.ts`: one `HostServices.issues` member, one `METHOD_CAPABILITY_MAP` entry and one gated handler. These are the typed RPC method tables; a method missing from any of them does not compile or is not routed.
- `packages/plugins/sdk/src/protocol.ts`: one `WorkerToHostMethods["issues.createAttachment"]` entry (the RPC contract).
- `packages/plugins/sdk/src/types.ts` and `index.ts`: the new `PluginIssueAttachmentCreateInput` type, the `PluginIssuesClient.createAttachment` signature and its export. The public plugin API surface is declared here.
- `packages/shared/src/constants.ts`: `issue.attachments.write` in `PLUGIN_CAPABILITIES`, next to `issue.attachments.read`. A manifest cannot declare a capability that is not in this list.
- `server/src/services/plugin-capability-validator.ts`: one `OPERATION_CAPABILITIES` entry for the new operation.

It is not a plugin or config seam because plugins cannot reach the host's attachment storage any other way, and the read side (`issue.attachments.read`) is already an upstream host capability; this is its write counterpart. When it is offered upstream, the new module can fold back into `buildHostServices` if upstream prefers.

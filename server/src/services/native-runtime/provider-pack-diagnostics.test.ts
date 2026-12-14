import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../middleware/logger.js";
import { createProcessMetricsRegistry } from "../../process-metrics.js";
import { BROKEN_OPENCODE_PLACEHOLDER, localCommandRunner, writeProviderPackFixture } from "../../__tests__/helpers/provider-pack-fixture.js";
import {
  DISCOVER_PREINSTALLED_PROVIDER_PACK_COMMAND,
  diagnoseRemoteProviderPack,
  parsePreinstalledProviderPackRoot,
  probeSandboxProviderPackHealth,
  providerPackDiagnosticProviders,
} from "./provider-pack-diagnostics.js";
import { providerPackProbeCounts, resetProviderPackMetricsForTest } from "./provider-pack-probe-metrics.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  resetProviderPackMetricsForTest();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function pack(options: Parameters<typeof writeProviderPackFixture>[1]) {
  const root = await mkdtemp(join(tmpdir(), "pack-diagnostics-"));
  roots.push(root);
  return { root, manifest: await writeProviderPackFixture(root, options) };
}

describe("provider pack diagnostics", () => {
  it("lists OpenCode, the builtin ACPX agents and every declared asset provider", async () => {
    const { manifest } = await pack({ assets: { antigravity: "a", cursor: "c" }, writeAssets: false });
    expect(providerPackDiagnosticProviders(manifest)).toEqual([
      { kind: "opencode" },
      ...["antigravity", "claude", "codex", "cursor", "grok"].map(agent => ({ kind: "acpx", agent })),
    ]);
  });

  it("reports a broken OpenCode binary without stopping at it, and clears the gauge once healthy", async () => {
    const warn = vi.spyOn(logger, "warn");
    const info = vi.spyOn(logger, "info");
    const broken = await pack({ opencodeCommand: BROKEN_OPENCODE_PLACEHOLDER, assets: { antigravity: "antigravity-v1" } });
    const report = await diagnoseRemoteProviderPack({ runner: localCommandRunner(broken.root), cwd: broken.root,
      packRoot: broken.root, manifest: broken.manifest, environmentId: "env-1" });
    expect(report).toEqual({
      ok: false,
      packDigest: broken.manifest.digest,
      checkedProviders: ["opencode", "acpx:antigravity", "acpx:claude", "acpx:codex", "acpx:grok"],
      unhealthyProviders: [{ provider: "opencode", check: "opencode_verifier_failed", outcome: "incompatible" }],
    });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "provider_pack.diagnostic_unhealthy", provider: "opencode",
      check: "opencode_verifier_failed", packDigest: broken.manifest.digest, environmentId: "env-1", detail: expect.any(String) }),
    expect.any(String));
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: "provider_pack.diagnostic_healthy", provider: "acpx:claude" }), expect.any(String));
    expect(providerPackProbeCounts()).toEqual(expect.arrayContaining([
      { scope: "diagnostic", provider: "opencode", outcome: "incompatible", check: "opencode_verifier_failed", count: 1 },
      { scope: "diagnostic", provider: "acpx:claude", outcome: "ok", check: "none", count: 1 },
    ]));

    const registry = createProcessMetricsRegistry();
    let text = await registry.metrics();
    expect(text).toMatch(/^paperclip_provider_pack_diagnostic_unhealthy\{provider="opencode",check="opencode_verifier_failed"\} 1$/m);
    expect(text).toMatch(/^paperclip_provider_pack_probe_total\{scope="diagnostic",provider="opencode",outcome="incompatible",check="opencode_verifier_failed"\} 1$/m);
    expect(text).toMatch(/^paperclip_provider_pack_probe_total\{scope="diagnostic",provider="acpx:claude",outcome="ok",check="none"\} 1$/m);
    expect(text).not.toMatch(/paperclip_provider_pack_diagnostic_unhealthy\{provider="acpx:claude"/);
    // Labels never carry paths, digests or environment identity.
    expect(text).not.toContain(broken.root);
    expect(text).not.toContain("env-1");

    const healthy = await pack({});
    const recovered = await diagnoseRemoteProviderPack({ runner: localCommandRunner(healthy.root), cwd: healthy.root,
      packRoot: healthy.root, manifest: healthy.manifest, environmentId: "env-1" });
    expect(recovered).toMatchObject({ ok: true, unhealthyProviders: [] });
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: "provider_pack.diagnostic_healthy", provider: "opencode" }), expect.any(String));
    text = await registry.metrics();
    expect(text).toMatch(/^paperclip_provider_pack_diagnostic_unhealthy\{provider="opencode",check="opencode_verifier_failed"\} 0$/m);
  });

  it("never throws, even when the runner fails", async () => {
    const { root, manifest } = await pack({});
    const report = await diagnoseRemoteProviderPack({ runner: { execute: async () => { throw new Error("gateway down token=secret"); } },
      cwd: root, packRoot: root, manifest });
    expect(report.ok).toBe(false);
    expect(report.unhealthyProviders.every(entry => entry.outcome === "unavailable")).toBe(true);
    expect(JSON.stringify(report)).not.toContain("secret");
  }, 30_000);

  it("discovers the preinstalled pack only from the sentinel line", () => {
    expect(DISCOVER_PREINSTALLED_PROVIDER_PACK_COMMAND).toContain("PAPERCLIP_PACK_ROOT=");
    expect(parsePreinstalledProviderPackRoot("Linux\nx86_64\nglibc\n")).toBeNull();
    expect(parsePreinstalledProviderPackRoot("PAPERCLIP_PACK_ROOT=relative\nPAPERCLIP_PACK_ROOT=/a/../b\n")).toBeNull();
    expect(parsePreinstalledProviderPackRoot("noise\nPAPERCLIP_PACK_ROOT=/opt/paperclip-runner/provider-pack\n")).toBe("/opt/paperclip-runner/provider-pack");
  });

  it("runs nothing on the sandbox without a controller manifest, and skips another platform or no preinstalled pack", async () => {
    const execute = vi.fn();
    expect(await probeSandboxProviderPackHealth({ runner: { execute }, loadManifest: async () => null })).toBeNull();
    const { root, manifest } = await pack({});
    expect(await probeSandboxProviderPackHealth({ runner: { execute }, loadManifest: async () => manifest,
      platform: { platform: "linux", architecture: "riscv64" } })).toBeNull();
    expect(execute).not.toHaveBeenCalled();
    execute.mockResolvedValue({ exitCode: 0, timedOut: false, stdout: "Linux\nx86_64\nglibc\n", stderr: "" });
    expect(await probeSandboxProviderPackHealth({ runner: { execute }, loadManifest: async () => manifest })).toBeNull();
    expect(execute).toHaveBeenCalledOnce();
    const local = localCommandRunner(root);
    const report = await probeSandboxProviderPackHealth({ environmentId: "env-1", loadManifest: async () => manifest, runner: {
      execute: async request => request.args?.[1] === DISCOVER_PREINSTALLED_PROVIDER_PACK_COMMAND
        ? { exitCode: 0, signal: null, timedOut: false, stdout: `PAPERCLIP_PACK_ROOT=${root}\n`, stderr: "", pid: null, startedAt: null }
        : local.execute(request),
    } });
    expect(report).toMatchObject({ ok: true, packDigest: manifest.digest, unhealthyProviders: [] });
  });
});

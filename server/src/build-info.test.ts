import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { logStartupBuildInfo, readBuildInfo, type BuildInfoSource } from "./build-info.js";
import { createProcessMetricsRegistry } from "./process-metrics.js";

const SHA = "d2d37532f0a1b2c3d4e5f60718293a4b5c6d7e8f";

/** A fake db whose instance_admin count query resolves to `adminCount` (or rejects). */
function fakeDb(adminCount: number | Error): Db {
  const chain = {
    from: () => chain,
    where: () => chain,
    then: (onFulfilled: (rows: { count: number }[]) => unknown, onRejected?: (err: unknown) => unknown) =>
      (adminCount instanceof Error
        ? Promise.reject(adminCount)
        : Promise.resolve([{ count: adminCount }])).then(onFulfilled, onRejected),
  };
  return { select: () => chain } as unknown as Db;
}

function source(overrides: Partial<BuildInfoSource> = {}): BuildInfoSource {
  return {
    deploymentMode: "authenticated",
    deploymentExposure: "public",
    env: {},
    commit: () => SHA,
    version: "0.3.1-1796492731",
    ...overrides,
  };
}

describe("build info", () => {
  it("exports paperclip_build_info with bounded, non-secret labels", async () => {
    const registry = createProcessMetricsRegistry({ buildInfo: source({ db: fakeDb(1) }) });
    const text = await registry.metrics();

    expect(text).toContain("# TYPE paperclip_build_info gauge");
    const series = text.split("\n").filter((line) => line.startsWith("paperclip_build_info{"));
    expect(series).toEqual([
      `paperclip_build_info{commit="${SHA}",version="0.3.1-1796492731",bootstrap_status="ready",hosted_google_ai_login_supported="true"} 1`,
    ]);
  });

  it("reports bootstrap_pending until the first instance admin exists, as /api/health does", async () => {
    let admins = 0;
    const db = { select: () => fakeDb(admins).select() } as unknown as Db;
    const registry = createProcessMetricsRegistry({ buildInfo: source({ db }) });

    expect(await registry.metrics()).toMatch(/^paperclip_build_info\{.*bootstrap_status="bootstrap_pending".*\} 1$/m);
    admins = 1;
    const text = await registry.metrics();
    // The series is replaced, not accumulated.
    expect(text.match(/^paperclip_build_info\{/gm)).toHaveLength(1);
    expect(text).toMatch(/^paperclip_build_info\{.*bootstrap_status="ready".*\} 1$/m);
  });

  it("treats local_trusted and cloud-managed instances as ready without a query, and a failed read as unknown", async () => {
    const failing = fakeDb(new Error("db down"));
    expect((await readBuildInfo(source({ deploymentMode: "local_trusted", db: failing }))).bootstrapStatus).toBe("ready");
    expect((await readBuildInfo(source({ env: { PAPERCLIP_MANAGED_CONFIG: "{}" }, db: failing }))).bootstrapStatus)
      .toBe("ready");
    expect((await readBuildInfo(source({ db: failing }))).bootstrapStatus).toBe("unknown");
    expect((await readBuildInfo(source({ commit: () => null, version: "" }))).commit).toBe("unknown");
  });

  it("emits no series when build info is not configured", async () => {
    const registry = createProcessMetricsRegistry();
    expect(await registry.metrics()).not.toContain("paperclip_build_info");
  });

  it("logs one structured startup line with the same non-secret metadata", async () => {
    const info = vi.fn();
    await logStartupBuildInfo({ info }, source({ db: fakeDb(1) }));

    expect(info).toHaveBeenCalledTimes(1);
    const [fields, message] = info.mock.calls[0]!;
    expect(message).toBe("paperclip build info");
    expect(fields).toEqual({
      event: "paperclip_build_info",
      commit: SHA,
      version: "0.3.1-1796492731",
      bootstrapStatus: "ready",
      hostedGoogleAiLoginSupported: true,
      deploymentMode: "authenticated",
    });
    expect(JSON.parse(JSON.stringify(fields))).toEqual(fields);
  });
});

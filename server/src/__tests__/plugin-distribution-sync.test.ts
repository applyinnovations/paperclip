import { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSyncer,
  parseImageRef,
  parsePins,
  readTarEntries,
  type FetchLike,
} from "../plugin-distribution-sync.js";
import { distributionBundleDigest, readDistributionPluginCatalog } from "../services/distribution-plugin-catalog.js";
import { BUNDLED_PLUGIN_CATALOG } from "../services/bundled-plugins.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function tempDir(prefix: string) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix))); roots.push(dir); return dir;
}

const HOST = "registry.example";
const digestOf = (data: Buffer | string) => `sha256:${createHash("sha256").update(data).digest("hex")}`;

type TarInput = { name: string; type?: "0" | "2" | "5"; mode?: number; data?: string; linkname?: string };

/** A ustar archive; names over 100 bytes get a pax header. */
function tar(entries: TarInput[]): Buffer {
  const blocks: Buffer[] = [];
  const header = (name: string, type: string, mode: number, size: number, linkname = "") => {
    const block = Buffer.alloc(512);
    block.write(name.slice(0, 100), 0);
    block.write(mode.toString(8).padStart(7, "0"), 100);
    block.write("0000000", 108); block.write("0000000", 116);
    block.write(size.toString(8).padStart(11, "0"), 124);
    block.write("00000000000", 136);
    block.write(type, 156);
    block.write(linkname, 157);
    block.write("ustar\0", 257); block.write("00", 263);
    block.fill(" ", 148, 156);
    let sum = 0; for (const byte of block) sum += byte;
    block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return block;
  };
  const pad = (data: Buffer) => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? "");
    if (Buffer.byteLength(entry.name) > 100) {
      const record = (body: string) => { let len = body.length + 3; let r = `${len} ${body}\n`; while (r.length !== len) { len = r.length; r = `${len} ${body}\n`; } return r; };
      const pax = Buffer.from(record(`path=${entry.name}`));
      blocks.push(header("PaxHeader", "x", 0o644, pax.length), pad(pax));
    }
    blocks.push(header(entry.name, entry.type ?? "0", entry.mode ?? 0o444, entry.type && entry.type !== "0" ? 0 : data.length, entry.linkname));
    if (!entry.type || entry.type === "0") blocks.push(pad(data));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/** A Nix-style plugin image: the bundle in the store, `/distribution` a symlink to it. */
function pluginImage(opts: { key: string; version: string; worker?: string; catalogKey?: string; tamperDigest?: boolean }) {
  const bundleDir = tempDir("bundle-");
  const files: Record<string, { data: string; mode: number }> = {
    "package.json": { data: JSON.stringify({ name: opts.key, version: opts.version, paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }), mode: 0o444 },
    "dist/manifest.js": { data: `export default ${JSON.stringify(opts.version)};`, mode: 0o444 },
    "dist/worker.js": { data: opts.worker ?? "export default {};", mode: 0o444 },
    [`node_modules/${"deep/".repeat(20)}index.js`]: { data: "module.exports = 1;", mode: 0o555 },
  };
  for (const [name, file] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(bundleDir, name)), { recursive: true });
    writeFileSync(path.join(bundleDir, name), file.data, { mode: file.mode });
  }
  const digest = opts.tamperDigest ? `sha256:${"0".repeat(64)}` : distributionBundleDigest(bundleDir);
  const store = `nix/store/${"b".repeat(32)}-${opts.key}-distribution-${opts.version}`;
  const catalog = JSON.stringify({ schemaVersion: 1, plugins: [{ key: opts.catalogKey ?? opts.key, pluginKey: opts.key, version: opts.version, directory: opts.key, digest }] });
  const layers = [
    gzipSync(tar([{ name: `nix/store/${"a".repeat(32)}-coreutils/bin/ls`, data: "ELF", mode: 0o555 }])),
    gzipSync(tar([
      { name: `${store}/distribution/`, type: "5", mode: 0o555 },
      { name: `${store}/distribution/catalog.json`, data: catalog },
      ...Object.entries(files).map(([name, file]) => ({ name: `${store}/distribution/${opts.key}/${name}`, data: file.data, mode: file.mode })),
    ])),
    gzipSync(tar([{ name: "distribution", type: "2", linkname: `/${store}/distribution` }])),
  ];
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: { mediaType: "application/vnd.docker.container.image.v1+json", digest: digestOf("{}"), size: 2 },
    layers: layers.map((layer) => ({ mediaType: "application/vnd.docker.image.rootfs.diff.tar.gzip", digest: digestOf(layer), size: layer.length })),
  }));
  return { manifest, manifestDigest: digestOf(manifest), layers, bundleDigest: digest };
}

/** An in-memory registry speaking the pull side of the distribution API. */
function registry() {
  const manifests = new Map<string, Buffer>();
  const blobs = new Map<string, Buffer>();
  const requests: { url: string; authorization?: string }[] = [];
  const publish = (repository: string, image: ReturnType<typeof pluginImage>, tamper?: "manifest" | "layer") => {
    manifests.set(`${repository}@${image.manifestDigest}`, tamper === "manifest" ? Buffer.concat([image.manifest, Buffer.from(" ")]) : image.manifest);
    image.layers.forEach((layer, index) => blobs.set(digestOf(layer), tamper === "layer" && index === 1 ? gzipSync(Buffer.from("x")) : layer));
    return `${HOST}/${repository}:v${image.manifestDigest.slice(7, 13)}@${image.manifestDigest}`;
  };
  const fetch: FetchLike = async (url, init) => {
    requests.push({ url, authorization: init?.headers?.Authorization });
    const match = /^https:\/\/registry\.example\/v2\/(.+)\/(manifests|blobs)\/(sha256:[a-f0-9]{64})$/.exec(url);
    const body = match && (match[2] === "manifests" ? manifests.get(`${match[1]}@${match[3]}`) : blobs.get(match[3]!));
    return body ? new Response(new Uint8Array(body), { status: 200 }) : new Response("not found", { status: 404 });
  };
  return { publish, fetch, requests };
}

function setup(allowedKeys = ["github"]) {
  const dir = tempDir("plugin-sync-");
  const target = path.join(dir, "distribution");
  mkdirSync(target);
  const pinsFile = path.join(dir, "pins.yaml");
  const authFile = path.join(dir, "auth.json");
  writeFileSync(authFile, JSON.stringify({ auths: { [HOST]: { username: "plugin-sync", password: "pw" } } }));
  const reg = registry();
  const logs: string[] = [];
  const syncer = createSyncer({
    pinsFile, targetDir: target, registryHost: HOST, allowedKeys, authFile, workDir: dir, fetch: reg.fetch,
    logger: { info: (_o, msg) => logs.push(msg), error: (o, msg) => logs.push(`${msg}: ${String(o.err)}`) },
  });
  const pin = (pins: Record<string, string>) => writeFileSync(pinsFile, Object.entries(pins)
    .map(([key, ref]) => `${key}: ${ref} # {"$imagepolicy": "flux-system:${key}"}`).join("\n") + "\n");
  return { dir, target, syncer, reg, pin, logs };
}

describe("plugin-distribution-sync", () => {
  it("parses pins with image-policy markers and rejects anything else", () => {
    expect([...parsePins(`# pins\n\ngithub: ${HOST}/a:1@sha256:${"a".repeat(64)} # {"$imagepolicy": "flux-system:a"}\nmac-lanes: "${HOST}/b@sha256:${"b".repeat(64)}"\n`)])
      .toEqual([["github", `${HOST}/a:1@sha256:${"a".repeat(64)}`], ["mac-lanes", `${HOST}/b@sha256:${"b".repeat(64)}`]]);
    expect(() => parsePins("github:\n  nested: x")).toThrow(/line 1/);
    expect(() => parsePins(`a: x\na: y`)).toThrow(/twice/);
  });

  it("accepts only digest-pinned images on the allowed registry", () => {
    expect(parseImageRef(`${HOST}/paperclip-plugin-github:abc@sha256:${"c".repeat(64)}`, HOST)).toMatchObject({ repository: "paperclip-plugin-github", tag: "abc" });
    expect(() => parseImageRef(`${HOST}/paperclip-plugin-github:abc`, HOST)).toThrow(/sha256/);
    expect(() => parseImageRef(`evil.example/paperclip-plugin-github@sha256:${"c".repeat(64)}`, HOST)).toThrow(/allowed registry/);
    expect(() => parseImageRef(`${HOST}.evil.example/x@sha256:${"c".repeat(64)}`, HOST)).toThrow(/allowed registry/);
  });

  it("reads pax long names", () => {
    const name = `${"long/".repeat(30)}file.js`;
    expect(readTarEntries(tar([{ name, data: "x" }])).map((e) => e.path)).toEqual([name]);
  });

  it("installs a pinned bundle the server's catalog reader accepts, then upgrades it in a new directory", async () => {
    const { target, syncer, reg, pin } = setup();
    const v1 = pluginImage({ key: "github", version: "0.1.0" });
    pin({ github: reg.publish("paperclip-plugin-github", v1) });
    expect(await syncer.syncOnce()).toBe(true);

    let catalog = readDistributionPluginCatalog(path.dirname(target), BUNDLED_PLUGIN_CATALOG);
    expect(catalog).toEqual([expect.objectContaining({ key: "github", version: "0.1.0", digest: v1.bundleDigest, directory: `github-${v1.bundleDigest.slice(7, 19)}` })]);
    expect(reg.requests.every((r) => r.authorization === `Basic ${Buffer.from("plugin-sync:pw").toString("base64")}`)).toBe(true);

    const v2 = pluginImage({ key: "github", version: "0.2.0", worker: "export default 2;" });
    pin({ github: reg.publish("paperclip-plugin-github", v2) });
    expect(await syncer.syncOnce()).toBe(true);
    catalog = readDistributionPluginCatalog(path.dirname(target), BUNDLED_PLUGIN_CATALOG);
    expect(catalog).toEqual([expect.objectContaining({ version: "0.2.0", digest: v2.bundleDigest })]);
    // The previous bundle stays for the worker still running it.
    expect(readdirSync(target).sort()).toEqual(["catalog.json", `github-${v1.bundleDigest.slice(7, 19)}`, `github-${v2.bundleDigest.slice(7, 19)}`].sort());

    const v3 = pluginImage({ key: "github", version: "0.3.0", worker: "export default 3;" });
    pin({ github: reg.publish("paperclip-plugin-github", v3) });
    expect(await syncer.syncOnce()).toBe(true);
    expect(readdirSync(target)).not.toContain(`github-${v1.bundleDigest.slice(7, 19)}`);
  });

  it.each([
    ["a key outside PAPERCLIP_PLUGIN_AUTO_INSTALL", (r: ReturnType<typeof registry>) => ({ other: r.publish("x", pluginImage({ key: "other", version: "1.0.0" })) }), /not in PAPERCLIP_PLUGIN_AUTO_INSTALL/],
    ["an image on another registry", () => ({ github: `ghcr.io/x/y@sha256:${"d".repeat(64)}` }), /allowed registry/],
    ["a tag without a digest", () => ({ github: `${HOST}/paperclip-plugin-github:latest` }), /sha256/],
    ["a manifest that does not match its digest", (r: ReturnType<typeof registry>) => ({ github: r.publish("paperclip-plugin-github", pluginImage({ key: "github", version: "1.0.0" }), "manifest") }), /manifest digest mismatch/],
    ["a layer that does not match its digest", (r: ReturnType<typeof registry>) => ({ github: r.publish("paperclip-plugin-github", pluginImage({ key: "github", version: "1.0.0" }), "layer") }), /blob digest mismatch/],
    ["an image shipping another key", (r: ReturnType<typeof registry>) => ({ github: r.publish("paperclip-plugin-github", pluginImage({ key: "github", version: "1.0.0", catalogKey: "mac-lanes" })) }), /exactly the pinned key/],
    ["a bundle that does not match its catalog digest", (r: ReturnType<typeof registry>) => ({ github: r.publish("paperclip-plugin-github", pluginImage({ key: "github", version: "1.0.0", tamperDigest: true })) }), /bundle digest mismatch/],
  ])("refuses %s and writes no catalog", async (_name, pins, error) => {
    const { target, syncer, reg, pin, logs } = setup();
    pin(pins(reg));
    expect(await syncer.syncOnce()).toBe(false);
    expect(readdirSync(target)).toEqual([]);
    expect(logs.join("\n")).toMatch(error);
  });

  it("keeps the last good bundle when a new pin fails", async () => {
    const { target, syncer, reg, pin } = setup();
    const v1 = pluginImage({ key: "github", version: "0.1.0" });
    pin({ github: reg.publish("paperclip-plugin-github", v1) });
    expect(await syncer.syncOnce()).toBe(true);
    const before = readFileSync(path.join(target, "catalog.json"), "utf8");

    pin({ github: reg.publish("paperclip-plugin-github", pluginImage({ key: "github", version: "0.2.0", tamperDigest: true })) });
    expect(await syncer.syncOnce()).toBe(false);
    expect(readFileSync(path.join(target, "catalog.json"), "utf8")).toBe(before);
    expect(readDistributionPluginCatalog(path.dirname(target), BUNDLED_PLUGIN_CATALOG)[0]?.version).toBe("0.1.0");
  });
});

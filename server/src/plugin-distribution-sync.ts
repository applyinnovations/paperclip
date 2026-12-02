/**
 * plugin-distribution-sync: keep a distribution catalog
 * (doc/plugins/DISTRIBUTION-PLUGINS.md) in step with a file of pinned plugin
 * images, so a pin change upgrades the plugin in the running server
 * (PAPERCLIP_DISTRIBUTION_CATALOG_WATCH) without a new pod.
 *
 * It runs beside the server (a Kubernetes sidecar sharing an emptyDir that the
 * server mounts read-only), never inside it: the registry credential, the
 * network fetch and the archive extraction stay out of the server process.
 *
 * The pins file has one `<catalog key>: <image>` line per plugin, YAML-shaped
 * so image automation can keep a marker comment on each line:
 *
 *   github: registry.example/paperclip-plugin-github:1a2b3c@sha256:<64 hex> # {"$imagepolicy": "…"}
 *
 * Each pin must
 * - name a key in PAPERCLIP_PLUGIN_AUTO_INSTALL (the server's selection);
 * - name an image on the one allowed registry host, by `sha256` digest;
 * - resolve to an image whose `/distribution/catalog.json` lists exactly that
 *   key, with a bundle whose recomputed digest matches the catalog's.
 *
 * The manifest and every layer are checked against their digests before use.
 * Each bundle lands in a new directory `<directory>-<12 hex of its digest>`,
 * and `catalog.json` is replaced with a rename, so the server never reads a
 * half-written bundle and a running worker keeps its files; the previous
 * catalog's directories are kept, older ones removed. A pin that fails keeps
 * its last good bundle. Until every pin has synced once, no catalog is
 * written, so a startup probe on `catalog.json` holds the server until then.
 *
 * Environment:
 *   PAPERCLIP_PLUGIN_SYNC_PINS_FILE     pins file (a mounted ConfigMap; required)
 *   PAPERCLIP_PLUGIN_SYNC_TARGET        distribution directory to write (required)
 *   PAPERCLIP_PLUGIN_SYNC_REGISTRY      the only registry host pins may use (required)
 *   PAPERCLIP_PLUGIN_SYNC_AUTH_FILE     docker config JSON with that host's pull credential
 *   PAPERCLIP_PLUGIN_SYNC_WORK_DIR      scratch for layer blobs (default: the OS temp dir)
 *   PAPERCLIP_PLUGIN_SYNC_INTERVAL_SECONDS  how often to re-read the pins (default 10)
 *   PAPERCLIP_PLUGIN_AUTO_INSTALL       the keys pins may name
 *   --once                              sync once and exit (non-zero on any failure)
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import {
  distributionBundleDigest,
  distributionPluginCatalogSchema,
} from "./services/distribution-plugin-catalog.js";

const SEGMENT = /^[a-z][a-z0-9.-]{0,99}$/;
const MAX_BLOB_BYTES = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_LAYER_BYTES = 1024 * 1024 * 1024;
const MAX_SYMLINK_HOPS = 40;

// ---------------------------------------------------------------------------
// Pins and image references
// ---------------------------------------------------------------------------

export interface ImageRef {
  host: string;
  repository: string;
  tag: string | null;
  digest: string;
  raw: string;
}

const IMAGE_REF = /^([a-z0-9.-]+(?::[0-9]{1,5})?)\/([a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*)(?::([A-Za-z0-9_][A-Za-z0-9_.-]{0,127}))?@(sha256:[a-f0-9]{64})$/;

export function parseImageRef(raw: string, allowedHost: string): ImageRef {
  const match = IMAGE_REF.exec(raw);
  if (!match) throw new Error(`"${raw}" is not <registry>/<repository>[:<tag>]@sha256:<64 hex>`);
  const [, host, repository, tag, digest] = match;
  if (host !== allowedHost) throw new Error(`"${raw}" is not on the allowed registry ${allowedHost}`);
  return { host: host!, repository: repository!, tag: tag ?? null, digest: digest!, raw };
}

/** `key: ref  # comment` lines; blank and comment lines are skipped, anything else is an error. */
export function parsePins(text: string): Map<string, string> {
  const pins = new Map<string, string>();
  text.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed === "---") return;
    const match = /^([a-z][a-z0-9.-]{0,99}):\s+("?)([^\s"#]+)\2(?:\s+#.*)?$/.exec(trimmed);
    if (!match) throw new Error(`pins line ${index + 1} is not "<key>: <image>"`);
    if (pins.has(match[1]!)) throw new Error(`pins list "${match[1]}" twice`);
    pins.set(match[1]!, match[3]!);
  });
  return pins;
}

// ---------------------------------------------------------------------------
// Registry client (OCI distribution, pull by digest)
// ---------------------------------------------------------------------------

export type FetchLike = (url: string, init?: { headers?: Record<string, string> }) => Promise<Response>;

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
];

interface Descriptor { mediaType?: string; digest: string; size?: number; platform?: { os?: string; architecture?: string } }

function sha256(data: Buffer | string): string {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

export function registryCredential(authFile: string | undefined, host: string): string | null {
  if (!authFile) return null;
  const config = JSON.parse(fs.readFileSync(authFile, "utf8")) as { auths?: Record<string, { auth?: string; username?: string; password?: string }> };
  const entry = config.auths?.[host] ?? config.auths?.[`https://${host}`];
  if (!entry) return null;
  if (entry.auth) return entry.auth;
  if (entry.username !== undefined && entry.password !== undefined) {
    return Buffer.from(`${entry.username}:${entry.password}`).toString("base64");
  }
  return null;
}

export function createRegistryClient(ref: Pick<ImageRef, "host" | "repository">, opts: { basicAuth: string | null; fetch?: FetchLike; scheme?: "https" | "http" }) {
  const doFetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const base = `${opts.scheme ?? "https"}://${ref.host}/v2/${ref.repository}`;
  let authorization: string | null = opts.basicAuth ? `Basic ${opts.basicAuth}` : null;

  async function bearerToken(challenge: string): Promise<string> {
    const params = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    if (!params.realm) throw new Error("registry token challenge has no realm");
    const url = new URL(params.realm);
    if (params.service) url.searchParams.set("service", params.service);
    url.searchParams.set("scope", params.scope ?? `repository:${ref.repository}:pull`);
    const response = await doFetch(url.toString(), { headers: opts.basicAuth ? { Authorization: `Basic ${opts.basicAuth}` } : {} });
    if (!response.ok) throw new Error(`registry token request failed: HTTP ${response.status}`);
    const body = await response.json() as { token?: string; access_token?: string };
    const token = body.token ?? body.access_token;
    if (!token) throw new Error("registry token response has no token");
    return `Bearer ${token}`;
  }

  async function get(pathname: string, accept?: string): Promise<Response> {
    const headers = (): Record<string, string> => ({
      ...(accept ? { Accept: accept } : {}),
      ...(authorization ? { Authorization: authorization } : {}),
    });
    let response = await doFetch(`${base}${pathname}`, { headers: headers() });
    const challenge = response.headers.get("www-authenticate");
    if (response.status === 401 && challenge?.toLowerCase().startsWith("bearer ")) {
      await response.body?.cancel();
      authorization = await bearerToken(challenge);
      response = await doFetch(`${base}${pathname}`, { headers: headers() });
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`registry GET ${ref.repository}${pathname.replace(/^\/[a-z]+/, "")}: HTTP ${response.status}`);
    }
    return response;
  }

  async function readLimited(response: Response, limit: number, sink?: fs.WriteStream): Promise<{ digest: string; bytes: Buffer | null; size: number }> {
    const hash = createHash("sha256");
    const chunks: Buffer[] = [];
    let size = 0;
    if (!response.body) throw new Error("registry response has no body");
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > limit) throw new Error(`registry response exceeds ${limit} bytes`);
      hash.update(chunk);
      if (sink) { if (!sink.write(chunk)) await new Promise<void>((resolve) => sink.once("drain", () => resolve())); }
      else chunks.push(Buffer.from(chunk));
    }
    return { digest: `sha256:${hash.digest("hex")}`, bytes: sink ? null : Buffer.concat(chunks), size };
  }

  return {
    /** The manifest by digest, verified, as parsed JSON with its media type. */
    async manifest(digest: string): Promise<{ mediaType: string; body: Record<string, unknown> }> {
      const response = await get(`/manifests/${digest}`, MANIFEST_TYPES.join(", "));
      const { digest: actual, bytes } = await readLimited(response, MAX_MANIFEST_BYTES);
      if (actual !== digest) throw new Error(`manifest digest mismatch: expected ${digest}, got ${actual}`);
      const body = JSON.parse(bytes!.toString("utf8")) as Record<string, unknown>;
      const mediaType = String(body.mediaType ?? response.headers.get("content-type") ?? "").split(";")[0]!.trim();
      return { mediaType, body };
    },
    /** Download a blob to `file`, verifying its digest and size. */
    async blob(descriptor: Descriptor, file: string): Promise<void> {
      const response = await get(`/blobs/${descriptor.digest}`);
      const sink = fs.createWriteStream(file, { mode: 0o600 });
      try {
        const { digest, size } = await readLimited(response, MAX_BLOB_BYTES, sink);
        await new Promise<void>((resolve, reject) => sink.end((err?: Error | null) => (err ? reject(err) : resolve())));
        if (digest !== descriptor.digest) throw new Error(`blob digest mismatch: expected ${descriptor.digest}, got ${digest}`);
        if (descriptor.size !== undefined && size !== descriptor.size) throw new Error(`blob ${descriptor.digest} size ${size}, expected ${descriptor.size}`);
      } catch (err) {
        sink.destroy();
        fs.rmSync(file, { force: true });
        throw err;
      }
    },
  };
}

function hostArchitecture(): string {
  return ({ x64: "amd64", arm64: "arm64" } as Record<string, string>)[process.arch] ?? process.arch;
}

/** Resolve an index to this platform's image manifest; return its layer descriptors. */
export async function imageLayers(client: ReturnType<typeof createRegistryClient>, digest: string): Promise<Descriptor[]> {
  let { mediaType, body } = await client.manifest(digest);
  if (mediaType.endsWith("image.index.v1+json") || mediaType.endsWith("manifest.list.v2+json") || Array.isArray(body.manifests)) {
    const manifests = (body.manifests ?? []) as Descriptor[];
    const match = manifests.find((m) => m.platform?.os === "linux" && m.platform?.architecture === hostArchitecture());
    if (!match) throw new Error(`image index has no linux/${hostArchitecture()} manifest`);
    ({ mediaType, body } = await client.manifest(match.digest));
  }
  const layers = body.layers as Descriptor[] | undefined;
  if (!Array.isArray(layers) || layers.length === 0) throw new Error("image manifest has no layers");
  for (const layer of layers) {
    if (typeof layer.digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(layer.digest)) throw new Error("image layer has no sha256 digest");
  }
  return layers;
}

// ---------------------------------------------------------------------------
// Image filesystem (tar layers) and /distribution extraction
// ---------------------------------------------------------------------------

type ImageNode =
  | { type: "file"; mode: number; layer: number; offset: number; size: number }
  | { type: "dir"; mode: number }
  | { type: "symlink"; target: string }
  | { type: "hardlink"; target: string };

function layerTar(file: string, mediaType: string | undefined): Buffer {
  const data = fs.readFileSync(file);
  const gzip = data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b;
  if (mediaType && /zstd/.test(mediaType)) throw new Error(`unsupported layer media type ${mediaType}`);
  return gzip ? gunzipSync(data, { maxOutputLength: MAX_LAYER_BYTES }) : data;
}

function tarString(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? length : end).toString("utf8");
}

function tarNumber(block: Buffer, start: number, length: number): number {
  if (block[start]! & 0x80) {
    // base-256 (GNU) for large values
    let value = 0;
    for (let i = start + 1; i < start + length; i++) value = value * 256 + block[i]!;
    return value;
  }
  const text = tarString(block, start, length).trim();
  return text === "" ? 0 : parseInt(text, 8);
}

/** Normalize an archive path; null for paths that would escape the root. */
export function normalizeImagePath(name: string): string | null {
  const parts: string[] = [];
  for (const part of name.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") return null;
    parts.push(part);
  }
  return parts.join("/");
}

export interface TarEntry { path: string; type: string; mode: number; offset: number; size: number; linkname: string }

/** Headers of a tar archive (ustar, GNU long names, pax path/linkpath/size). */
export function readTarEntries(tar: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  let longName: string | null = null;
  let longLink: string | null = null;
  let pax: Record<string, string> = {};
  while (offset + 512 <= tar.length) {
    const block = tar.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    const type = String.fromCharCode(block[156]!) || "0";
    let size = tarNumber(block, 124, 12);
    if (pax.size !== undefined) size = Number(pax.size);
    const dataOffset = offset + 512;
    if (dataOffset + size > tar.length) throw new Error("truncated tar layer");
    const data = tar.subarray(dataOffset, dataOffset + size);
    offset = dataOffset + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = tarString(data, 0, data.length); continue; }
    if (type === "K") { longLink = tarString(data, 0, data.length); continue; }
    if (type === "x") {
      pax = {};
      let text = data.toString("utf8");
      while (text.length) {
        const space = text.indexOf(" ");
        const length = parseInt(text.slice(0, space), 10);
        if (!(length > 0)) break;
        const record = text.slice(space + 1, length - 1);
        const equals = record.indexOf("=");
        pax[record.slice(0, equals)] = record.slice(equals + 1);
        text = text.slice(length);
      }
      continue;
    }
    if (type === "g") continue;
    const prefix = tarString(block, 345, 155);
    const name = pax.path ?? longName ?? (prefix ? `${prefix}/${tarString(block, 0, 100)}` : tarString(block, 0, 100));
    const linkname = pax.linkpath ?? longLink ?? tarString(block, 157, 100);
    entries.push({ path: name, type: type === "\0" ? "0" : type, mode: tarNumber(block, 100, 8), offset: dataOffset, size, linkname });
    longName = null; longLink = null; pax = {};
  }
  return entries;
}

export class ImageFilesystem {
  readonly nodes = new Map<string, ImageNode>();
  private children: Map<string, Set<string>> | null = null;

  /** Apply a layer's entries on top of the earlier layers (OCI whiteouts included). */
  applyLayer(layer: number, entries: readonly TarEntry[]): void {
    this.children = null;
    for (const entry of entries) {
      const normalized = normalizeImagePath(entry.path);
      if (normalized === null || normalized === "") continue;
      const base = path.posix.basename(normalized);
      const dir = path.posix.dirname(normalized) === "." ? "" : path.posix.dirname(normalized);
      if (base === ".wh..wh..opq") { this.removeChildren(dir); continue; }
      if (base.startsWith(".wh.")) { this.remove(dir ? `${dir}/${base.slice(4)}` : base.slice(4)); continue; }
      if (entry.type === "0" || entry.type === "7") this.nodes.set(normalized, { type: "file", mode: entry.mode, layer, offset: entry.offset, size: entry.size });
      else if (entry.type === "5") this.nodes.set(normalized, { type: "dir", mode: entry.mode });
      else if (entry.type === "2") this.nodes.set(normalized, { type: "symlink", target: entry.linkname });
      else if (entry.type === "1") {
        const target = normalizeImagePath(entry.linkname);
        if (target) this.nodes.set(normalized, { type: "hardlink", target });
      }
      // Devices, FIFOs and the like are not part of a bundle; ignore them.
    }
  }

  private remove(p: string): void {
    this.nodes.delete(p);
    this.removeChildren(p);
  }

  private removeChildren(dir: string): void {
    const prefix = dir ? `${dir}/` : "";
    for (const key of [...this.nodes.keys()]) if (key.startsWith(prefix) && key !== dir) this.nodes.delete(key);
  }

  private childIndex(): Map<string, Set<string>> {
    if (this.children) return this.children;
    const index = new Map<string, Set<string>>();
    for (const key of this.nodes.keys()) {
      const parts = key.split("/");
      for (let i = 0; i < parts.length; i++) {
        const parent = parts.slice(0, i).join("/");
        let set = index.get(parent);
        if (!set) index.set(parent, (set = new Set()));
        set.add(parts[i]!);
      }
    }
    this.children = index;
    return index;
  }

  /** Follow symlinks (absolute ones from the image root) to a real path. */
  resolve(p: string): string {
    let pending = p.split("/").filter((part) => part !== "" && part !== ".");
    const resolved: string[] = [];
    let hops = 0;
    while (pending.length) {
      const part = pending.shift()!;
      if (part === "..") { resolved.pop(); continue; }
      const candidate = [...resolved, part].join("/");
      const node = this.nodes.get(candidate);
      if (node?.type === "symlink") {
        if (++hops > MAX_SYMLINK_HOPS) throw new Error(`too many symbolic links resolving /${p}`);
        const target = node.target.split("/").filter((segment) => segment !== "" && segment !== ".");
        if (node.target.startsWith("/")) resolved.length = 0;
        pending = [...target, ...pending];
        continue;
      }
      resolved.push(part);
    }
    return resolved.join("/");
  }

  /** The node at a resolved path; directories may be implied by their children. */
  stat(resolved: string): ImageNode | null {
    const node = this.nodes.get(resolved);
    if (node) return node.type === "hardlink" ? this.stat(this.resolve(node.target)) : node;
    return this.childIndex().has(resolved) ? { type: "dir", mode: 0o755 } : null;
  }

  list(resolved: string): string[] {
    return [...(this.childIndex().get(resolved) ?? [])].sort();
  }
}

export interface PlannedFile { relativePath: string; mode: number; layer: number; offset: number; size: number }

/** The regular files below an image directory, symlinks dereferenced (`cp -RL`). */
export function planTree(image: ImageFilesystem, root: string): PlannedFile[] {
  const files: PlannedFile[] = [];
  let count = 0;
  const walk = (imagePath: string, relative: string, depth: number) => {
    if (depth > 32) throw new Error("distribution tree exceeds directory depth limit");
    const resolved = image.resolve(imagePath);
    const node = image.stat(resolved);
    if (!node) throw new Error(`/${imagePath} does not exist in the image`);
    if (node.type === "file") {
      if (++count > 10_000) throw new Error("distribution tree exceeds file limit");
      files.push({ relativePath: relative, mode: node.mode & 0o777, layer: node.layer, offset: node.offset, size: node.size });
      return;
    }
    if (node.type !== "dir") throw new Error(`/${imagePath} is not a file or directory`);
    for (const name of image.list(resolved)) walk(`${resolved}/${name}`, relative ? `${relative}/${name}` : name, depth + 1);
  };
  walk(root, "", 0);
  return files;
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

export interface SyncedPlugin {
  key: string;
  ref: string;
  entry: { key: string; pluginKey: string; version: string; directory: string; digest: string };
}

export interface SyncLogger { info(obj: Record<string, unknown>, msg: string): void; error(obj: Record<string, unknown>, msg: string): void }

const jsonLogger: SyncLogger = {
  info: (obj, msg) => process.stdout.write(`${JSON.stringify({ level: "info", time: new Date().toISOString(), msg, ...obj })}\n`),
  error: (obj, msg) => process.stderr.write(`${JSON.stringify({ level: "error", time: new Date().toISOString(), msg, ...obj })}\n`),
};

function removeTree(target: string): void {
  if (!fs.existsSync(target)) return;
  // Bundles hold read-only files and may hold read-only directories.
  const makeWritable = (p: string) => {
    const stat = fs.lstatSync(p);
    if (stat.isDirectory()) {
      fs.chmodSync(p, 0o755);
      for (const name of fs.readdirSync(p)) makeWritable(path.join(p, name));
    }
  };
  makeWritable(target);
  fs.rmSync(target, { recursive: true, force: true });
}

/** Pull one pinned image and install its bundle under `targetDir`; returns its catalog entry. */
export async function syncPlugin(input: {
  key: string;
  ref: ImageRef;
  targetDir: string;
  workDir: string;
  basicAuth: string | null;
  fetch?: FetchLike;
  scheme?: "https" | "http";
}): Promise<SyncedPlugin["entry"]> {
  const client = createRegistryClient(input.ref, { basicAuth: input.basicAuth, fetch: input.fetch, scheme: input.scheme });
  const layers = await imageLayers(client, input.ref.digest);
  const scratch = fs.mkdtempSync(path.join(input.workDir, "plugin-sync-"));
  const staging = path.join(input.targetDir, `.staging-${input.key}-${randomBytes(6).toString("hex")}`);
  try {
    const image = new ImageFilesystem();
    const layerFiles: string[] = [];
    for (const [index, layer] of layers.entries()) {
      const file = path.join(scratch, `layer-${index}`);
      await client.blob(layer, file);
      layerFiles.push(file);
      image.applyLayer(index, readTarEntries(layerTar(file, layer.mediaType)));
    }
    const planned = planTree(image, "distribution");
    // Group reads by layer so each layer is decompressed once more at most.
    const byLayer = new Map<number, PlannedFile[]>();
    for (const file of planned) {
      const list = byLayer.get(file.layer) ?? [];
      list.push(file);
      byLayer.set(file.layer, list);
    }
    fs.mkdirSync(staging, { mode: 0o755 });
    let total = 0;
    for (const [layer, files] of byLayer) {
      const tar = layerTar(layerFiles[layer]!, layers[layer]!.mediaType);
      for (const file of files) {
        total += file.size;
        if (total > 256 * 1024 * 1024) throw new Error("distribution tree exceeds size limit");
        const out = path.join(staging, ...file.relativePath.split("/"));
        fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o755 });
        fs.writeFileSync(out, tar.subarray(file.offset, file.offset + file.size), { mode: file.mode });
        fs.chmodSync(out, file.mode);
      }
    }
    const catalogFile = path.join(staging, "catalog.json");
    if (!fs.existsSync(catalogFile)) throw new Error("image has no /distribution/catalog.json");
    const catalog = distributionPluginCatalogSchema.parse(JSON.parse(fs.readFileSync(catalogFile, "utf8")));
    if (catalog.plugins.length !== 1 || catalog.plugins[0]!.key !== input.key) {
      throw new Error(`image catalog must list exactly the pinned key "${input.key}", found [${catalog.plugins.map((p) => p.key).join(", ")}]`);
    }
    const plugin = catalog.plugins[0]!;
    const bundle = path.join(staging, plugin.directory);
    const digest = distributionBundleDigest(bundle);
    if (digest !== plugin.digest) throw new Error(`bundle digest mismatch: catalog ${plugin.digest}, bundle ${digest}`);
    const directory = `${plugin.directory}-${plugin.digest.slice("sha256:".length, "sha256:".length + 12)}`;
    if (!SEGMENT.test(directory)) throw new Error(`bundle directory name "${directory}" is not a catalog segment`);
    const destination = path.join(input.targetDir, directory);
    if (fs.existsSync(destination)) {
      // Same digest already installed (an earlier run, or a restarted sidecar).
      if (distributionBundleDigest(destination) !== plugin.digest) {
        removeTree(destination);
        fs.renameSync(bundle, destination);
      }
    } else {
      fs.renameSync(bundle, destination);
    }
    return { ...plugin, directory };
  } finally {
    removeTree(staging);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export function writeCatalog(targetDir: string, entries: readonly SyncedPlugin["entry"][]): void {
  const sorted = [...entries].sort((a, b) => a.key.localeCompare(b.key));
  const body = `${JSON.stringify({ schemaVersion: 1, plugins: sorted }, null, 2)}\n`;
  distributionPluginCatalogSchema.parse(JSON.parse(body));
  const temp = path.join(targetDir, `.catalog-${randomBytes(6).toString("hex")}.json`);
  fs.writeFileSync(temp, body, { mode: 0o644 });
  fs.renameSync(temp, path.join(targetDir, "catalog.json"));
}

/** Remove bundle directories referenced by neither catalog, and stale staging. */
export function collectGarbage(targetDir: string, keep: ReadonlySet<string>): void {
  for (const name of fs.readdirSync(targetDir)) {
    if (name === "catalog.json" || keep.has(name)) continue;
    const full = path.join(targetDir, name);
    if (name.startsWith(".staging-") || name.startsWith(".catalog-") || /-[a-f0-9]{12}$/.test(name)) removeTree(full);
  }
}

export interface SyncConfig {
  pinsFile: string;
  targetDir: string;
  registryHost: string;
  allowedKeys: readonly string[];
  authFile?: string;
  workDir: string;
  fetch?: FetchLike;
  scheme?: "https" | "http";
  logger?: SyncLogger;
}

export function createSyncer(config: SyncConfig) {
  const log = config.logger ?? jsonLogger;
  /** Last good bundle per key. */
  const synced = new Map<string, SyncedPlugin>();
  // Directories of the catalog on disk (a restarted sidecar): the server may
  // still run workers from them, so they survive the first collection.
  let previousDirectories = new Set<string>();
  try {
    const existing = distributionPluginCatalogSchema.parse(JSON.parse(fs.readFileSync(path.join(config.targetDir, "catalog.json"), "utf8")));
    previousDirectories = new Set(existing.plugins.map((plugin) => plugin.directory));
  } catch { /* no catalog yet */ }
  let lastPins: string | null = null;
  let catalogWritten = fs.existsSync(path.join(config.targetDir, "catalog.json"));

  /** One pass: returns true when every pin is in the catalog at its pinned image. */
  async function syncOnce(): Promise<boolean> {
    let text: string;
    try { text = fs.readFileSync(config.pinsFile, "utf8"); }
    catch (err) { log.error({ pinsFile: config.pinsFile, err: String(err) }, "cannot read the pins file"); return false; }
    let pins: Map<string, string>;
    try { pins = parsePins(text); }
    catch (err) { log.error({ pinsFile: config.pinsFile, err: String(err) }, "invalid pins file; keeping the current bundles"); return false; }

    let ok = true;
    let changed = false;
    for (const [key, raw] of pins) {
      if (synced.get(key)?.ref === raw) continue;
      try {
        if (!config.allowedKeys.includes(key)) throw new Error(`key "${key}" is not in PAPERCLIP_PLUGIN_AUTO_INSTALL`);
        const ref = parseImageRef(raw, config.registryHost);
        const basicAuth = registryCredential(config.authFile, ref.host);
        const started = Date.now();
        const entry = await syncPlugin({ key, ref, targetDir: config.targetDir, workDir: config.workDir, basicAuth, fetch: config.fetch, scheme: config.scheme });
        const before = synced.get(key);
        synced.set(key, { key, ref: raw, entry });
        changed = true;
        log.info({ key, image: raw, version: entry.version, digest: entry.digest, directory: entry.directory, fromImage: before?.ref ?? null, ms: Date.now() - started }, "plugin bundle synced");
      } catch (err) {
        ok = false;
        log.error({ key, image: raw, err: err instanceof Error ? err.message : String(err), keeping: synced.get(key)?.ref ?? null }, "plugin bundle sync failed; keeping the last good bundle");
      }
    }
    // A removed pin drops out of the catalog (the server never uninstalls).
    for (const key of [...synced.keys()]) if (!pins.has(key)) { synced.delete(key); changed = true; }

    // Write only once every pin has synced, so the first catalog is complete.
    const complete = [...pins.keys()].every((key) => synced.has(key));
    if ((changed || !catalogWritten) && (complete || catalogWritten)) {
      const entries = [...synced.values()].map((plugin) => plugin.entry);
      writeCatalog(config.targetDir, entries);
      catalogWritten = true;
      const current = new Set(entries.map((entry) => entry.directory));
      collectGarbage(config.targetDir, new Set([...current, ...previousDirectories]));
      previousDirectories = current;
      log.info({ plugins: entries.map((entry) => `${entry.key}@${entry.version}`) }, "distribution catalog written");
    }
    lastPins = text;
    return ok && complete;
  }

  return {
    syncOnce,
    /** True when the pins file differs from the last pass, or a pin is not synced yet. */
    pending(): boolean {
      try { return fs.readFileSync(config.pinsFile, "utf8") !== lastPins; } catch { return true; }
    },
  };
}

export function configFromEnv(env: Record<string, string | undefined>): SyncConfig & { intervalMs: number } {
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const allowedKeys = (env.PAPERCLIP_PLUGIN_AUTO_INSTALL ?? "").split(",").map((key) => key.trim()).filter(Boolean);
  return {
    pinsFile: required("PAPERCLIP_PLUGIN_SYNC_PINS_FILE"),
    targetDir: required("PAPERCLIP_PLUGIN_SYNC_TARGET"),
    registryHost: required("PAPERCLIP_PLUGIN_SYNC_REGISTRY"),
    authFile: env.PAPERCLIP_PLUGIN_SYNC_AUTH_FILE?.trim() || undefined,
    workDir: env.PAPERCLIP_PLUGIN_SYNC_WORK_DIR?.trim() || os.tmpdir(),
    allowedKeys,
    intervalMs: Math.max(1, Number(env.PAPERCLIP_PLUGIN_SYNC_INTERVAL_SECONDS ?? 10) || 10) * 1000,
  };
}

async function main(argv: string[]): Promise<void> {
  const config = configFromEnv(process.env);
  const syncer = createSyncer(config);
  if (argv.includes("--once")) {
    process.exitCode = (await syncer.syncOnce()) ? 0 : 1;
    return;
  }
  // A failed pin is retried at most once a minute; a pins change at once.
  const retryMs = Math.max(config.intervalMs, 60_000);
  let lastAttempt = 0;
  let healthy = false;
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => { stopping = true; });
  while (!stopping) {
    const due = !healthy && Date.now() - lastAttempt >= retryMs;
    if (lastAttempt === 0 || syncer.pending() || due) {
      lastAttempt = Date.now();
      healthy = await syncer.syncOnce();
    }
    await new Promise((resolve) => setTimeout(resolve, config.intervalMs));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    jsonLogger.error({ err: err instanceof Error ? err.message : String(err) }, "plugin-distribution-sync stopped");
    process.exit(1);
  });
}

export { sha256 as sha256Digest };

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { canonicalProviderPackJson, type ProviderPackIdentity } from "../../services/native-runtime/provider-pack-compatibility.js";

/** A healthy OpenCode command reporting the pinned version. */
export const HEALTHY_OPENCODE_COMMAND = "#!/bin/sh\necho 1.18.34\n";
/**
 * The shape of the 479-byte `opencode` postinstall placeholder `pnpm deploy`
 * restored in the Dec 13-14 provider pack outage: it exits 1 on every call.
 */
export const BROKEN_OPENCODE_PLACEHOLDER = [
  "#!/usr/bin/env node",
  "// opencode-ai postinstall placeholder: the platform binary was never installed.",
  "console.error('It seems that your package manager failed to install the right version of the opencode CLI for your platform.');",
  "console.error('You can try manually installing the \"opencode-ai\" package for your platform.');",
  "process.exit(1);",
  "",
].join("\n");

const sha = (content: string | Buffer) => `sha256:${createHash("sha256").update(content).digest("hex")}`;
const treeSha = (fileName: string, content: string | Buffer) =>
  `sha256:${createHash("sha256").update(`file\0${fileName}\0${sha(content)}\n`).digest("hex")}`;

export type ProviderPackFixtureOptions = {
  /** Content of `node_modules/.bin/opencode`; the manifest records its digest. */
  opencodeCommand?: string;
  /** Installed package versions; null omits the package. Defaults to every pin. */
  packageVersions?: Partial<Record<"acpx" | "@agentclientprotocol/claude-agent-acp" | "@agentclientprotocol/codex-acp" | "opencode-ai", string | null>>;
  /** Asset providers the manifest declares, with their single `agent` file content. */
  assets?: Record<string, string | Buffer>;
  /** Write the declared asset trees into the pack (default true). */
  writeAssets?: boolean;
};

/**
 * Writes a complete provider pack at `root` whose manifest matches its
 * bytes, with the current Node as `nodeCommand`, and returns the manifest.
 */
export async function writeProviderPackFixture(root: string, options: ProviderPackFixtureOptions = {}): Promise<ProviderPackIdentity> {
  const write = async (relative: string, content: string | Buffer, mode?: number) => {
    const full = join(root, relative);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, mode ? { mode } : undefined);
  };
  await mkdir(join(root, "node_modules/node/bin"), { recursive: true });
  await symlink(process.execPath, join(root, "node_modules/node/bin/node"));
  const opencodeCommand = options.opencodeCommand ?? HEALTHY_OPENCODE_COMMAND;
  await write("node_modules/.bin/opencode", opencodeCommand, 0o755);
  await write("pnpm-lock.yaml", "lock");
  await write("node_modules/opencode-ai/bin/opencode.exe", "bin");
  await write("dist/cli/opencode-app-server-proxy.cjs", "proxy");
  await write("dist/cli/acpx-runtime-sidecar.cjs", "sidecar");
  await write("dist/providers/grok/launcher.cjs", "grok");
  const versions = { acpx: "1.0.0", "@agentclientprotocol/claude-agent-acp": "1.0.0", "@agentclientprotocol/codex-acp": "1.0.0",
    "opencode-ai": "1.18.34", ...options.packageVersions };
  for (const [pkg, version] of Object.entries(versions)) {
    if (version !== null) await write(`node_modules/${pkg}/package.json`, JSON.stringify({ version }));
  }
  const distDigest = sha([
    "directory\0cli\n",
    `file\0cli/acpx-runtime-sidecar.cjs\0${sha("sidecar")}\n`,
    `file\0cli/opencode-app-server-proxy.cjs\0${sha("proxy")}\n`,
    "directory\0providers\n",
    "directory\0providers/grok\n",
    `file\0providers/grok/launcher.cjs\0${sha("grok")}\n`,
  ].join(""));
  const providers: Record<string, { path: string; sha256: string }> = {};
  for (const [agent, content] of Object.entries(options.assets ?? {})) {
    const path = `provider-assets/${agent}/${process.platform}-${process.arch}`;
    providers[agent] = { path, sha256: treeSha("agent", content) };
    if (options.writeAssets !== false) await write(`${path}/agent`, content, 0o755);
  }
  const payload = {
    compatibility: { opencode: 1, acpx: 1 },
    contractDigest: sha("contracts"),
    pins: { opencode: "1.18.34", nodeMinimum: "20.0.0", acpx: "1.0.0", claudeAcp: "1.0.0", codexAcp: "1.0.0" },
    target: { platform: process.platform, architecture: process.arch },
    runnerSourceRevision: "a".repeat(40),
    distDigest,
    ...(Object.keys(providers).length > 0 ? { providers } : {}),
    artifacts: {
      nodeCommand: { path: "node_modules/node/bin/node", sha256: sha(readFileSync(process.execPath)) },
      productionLock: { path: "pnpm-lock.yaml", sha256: sha("lock") },
      opencodeCommand: { path: "node_modules/.bin/opencode", sha256: sha(opencodeCommand) },
      opencodeExecutable: { path: "node_modules/opencode-ai/bin/opencode.exe", sha256: sha("bin") },
      opencodeProxy: { path: "dist/cli/opencode-app-server-proxy.cjs", sha256: sha("proxy") },
      acpxSidecar: { path: "dist/cli/acpx-runtime-sidecar.cjs", sha256: sha("sidecar") },
      grokLauncher: { path: "dist/providers/grok/launcher.cjs", sha256: sha("grok") },
    },
  };
  const manifest = { schema: "paperclip-runner/remote-provider-pack/v1", payload, digest: sha(canonicalProviderPackJson(payload)) };
  await write("provider-pack.json", JSON.stringify(manifest));
  return manifest;
}

/** Runs commands as local processes, the way a sandbox runner reports them. */
export function localCommandRunner(cwd: string): CommandManagedRuntimeRunner & { execute: CommandManagedRuntimeRunner["execute"] } {
  return {
    async execute(request) {
      const startedAt = new Date().toISOString();
      try {
        const result = await promisify(execFile)(request.command, request.args ?? [], { cwd: request.cwd ?? cwd, timeout: 20_000 });
        return { stdout: result.stdout, stderr: result.stderr, exitCode: 0, signal: null, timedOut: false, pid: null, startedAt };
      } catch (error) {
        const failed = error as Error & { code?: unknown; stdout?: string; stderr?: string };
        if (typeof failed.code !== "number") throw error;
        return { stdout: failed.stdout ?? "", stderr: failed.stderr ?? "", exitCode: failed.code, signal: null, timedOut: false, pid: null, startedAt };
      }
    },
  };
}

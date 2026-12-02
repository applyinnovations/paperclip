import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { notFound } from "../errors.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { createDirectoryByteLedger, readByteBudgetEnv, type DirectoryByteLedger } from "./directory-byte-budget.js";

/**
 * Default byte budget for `data/workspace-operation-logs`. Oldest files are
 * removed first once the directory grows past it, so the logs can never fill
 * the volume. `PAPERCLIP_WORKSPACE_OPERATION_LOGS_MAX_BYTES` overrides it; `0`
 * disables the cap.
 */
export const DEFAULT_WORKSPACE_OPERATION_LOGS_MAX_BYTES = 256 * 1024 * 1024;

/**
 * Errors that mean the log volume cannot take more bytes. Workspace operations
 * (cleanup above all, because cleanup is what frees the disk) must keep running
 * when they happen, so the store degrades to a best-effort stderr line instead
 * of throwing.
 */
const LOG_WRITE_DEGRADE_CODES = new Set(["ENOSPC", "EDQUOT", "EROFS", "EMFILE", "ENFILE", "EIO", "EFBIG"]);

export function isLogWriteDegradeError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && LOG_WRITE_DEGRADE_CODES.has(code);
}

function writeDegradedLogLine(line: string) {
  try {
    process.stderr.write(`[workspace-operation-log] ${line}\n`);
  } catch {
    // stderr is best-effort too.
  }
}

export type WorkspaceOperationLogStoreType = "local_file";

export interface WorkspaceOperationLogHandle {
  store: WorkspaceOperationLogStoreType;
  logRef: string;
}

export interface WorkspaceOperationLogReadOptions {
  offset?: number;
  limitBytes?: number;
}

export interface WorkspaceOperationLogReadResult {
  content: string;
  nextOffset?: number;
}

export interface WorkspaceOperationLogFinalizeSummary {
  bytes: number;
  sha256?: string;
  compressed: boolean;
}

export interface WorkspaceOperationLogStore {
  begin(input: { companyId: string; operationId: string }): Promise<WorkspaceOperationLogHandle>;
  append(
    handle: WorkspaceOperationLogHandle,
    event: { stream: "stdout" | "stderr" | "system"; chunk: string; ts: string },
  ): Promise<void>;
  finalize(handle: WorkspaceOperationLogHandle): Promise<WorkspaceOperationLogFinalizeSummary>;
  read(handle: WorkspaceOperationLogHandle, opts?: WorkspaceOperationLogReadOptions): Promise<WorkspaceOperationLogReadResult>;
}

function safeSegments(...segments: string[]) {
  return segments.map((segment) => segment.replace(/[^a-zA-Z0-9._-]/g, "_"));
}

function resolveWithin(basePath: string, relativePath: string) {
  const resolved = path.resolve(basePath, relativePath);
  const base = path.resolve(basePath) + path.sep;
  if (!resolved.startsWith(base) && resolved !== path.resolve(basePath)) {
    throw new Error("Invalid log path");
  }
  return resolved;
}

export function createLocalFileWorkspaceOperationLogStore(basePath: string,
  options: { byteBudget?: DirectoryByteLedger } = {}): WorkspaceOperationLogStore {
  // Log refs whose file could not be created or extended. Their operation keeps
  // running; finalize reports the bytes that did land (or 0).
  const degraded = new Set<string>();
  const degrade = (logRef: string, error: unknown, detail: string) => {
    if (!isLogWriteDegradeError(error)) throw error;
    if (!degraded.has(logRef)) {
      if (degraded.size >= 4096) degraded.delete(degraded.values().next().value!);
      degraded.add(logRef);
      writeDegradedLogLine(`log writes for ${logRef} degraded to stderr (${(error as NodeJS.ErrnoException).code}): ${detail}`);
    }
  };

  async function ensureDir(relativeDir: string) {
    const dir = resolveWithin(basePath, relativeDir);
    await fs.mkdir(dir, { recursive: true });
  }

  async function readFileRange(filePath: string, offset: number, limitBytes: number): Promise<WorkspaceOperationLogReadResult> {
    const stat = await fs.stat(filePath).catch(() => null);
    if (!stat) throw notFound("Workspace operation log not found");

    const start = Math.max(0, Math.min(offset, stat.size));
    // No lower clamp to `start`: when the reader is fully caught up
    // (offset === size) that clamp made end === start and produced a
    // 1-byte-past-EOF range instead of an empty read.
    const end = Math.min(start + limitBytes - 1, stat.size - 1);

    if (start > end) {
      return { content: "", nextOffset: start < stat.size ? start : undefined };
    }

    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(filePath, { start, end });
      stream.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      stream.on("error", reject);
      stream.on("end", () => resolve());
    });

    const content = Buffer.concat(chunks).toString("utf8");
    const nextOffset = end + 1 < stat.size ? end + 1 : undefined;
    return { content, nextOffset };
  }

  async function sha256File(filePath: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const hash = createHash("sha256");
      const stream = createReadStream(filePath);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("error", reject);
      stream.on("end", () => resolve(hash.digest("hex")));
    });
  }

  return {
    async begin(input) {
      const [companyId] = safeSegments(input.companyId);
      const operationId = safeSegments(input.operationId)[0]!;
      const relDir = companyId;
      const relPath = path.join(relDir, `${operationId}.ndjson`);
      const absPath = resolveWithin(basePath, relPath);
      try {
        await ensureDir(relDir);
        await fs.writeFile(absPath, "", "utf8");
      } catch (error) {
        // A full disk must never stop the operation (cleanup is what frees it).
        degrade(relPath, error, "begin");
      }

      return { store: "local_file", logRef: relPath };
    },

    async append(handle, event) {
      if (handle.store !== "local_file") return;
      const absPath = resolveWithin(basePath, handle.logRef);
      const line = JSON.stringify({
        ts: event.ts,
        stream: event.stream,
        chunk: event.chunk,
      });
      if (degraded.has(handle.logRef)) {
        writeDegradedLogLine(line);
        return;
      }
      const persisted = `${line}\n`;
      const bytes = Buffer.byteLength(persisted, "utf8");
      // Over the hard byte cap the line goes to stderr, like a full disk.
      if (options.byteBudget && !await options.byteBudget.admit(bytes)) {
        degrade(handle.logRef, Object.assign(new Error("workspace-operation-logs byte budget reached"), { code: "EFBIG" }), "byte budget");
        writeDegradedLogLine(line);
        return;
      }
      try {
        await fs.appendFile(absPath, persisted, "utf8");
        options.byteBudget?.commit(bytes);
      } catch (error) {
        options.byteBudget?.release(bytes);
        degrade(handle.logRef, error, "append");
        writeDegradedLogLine(line);
      }
    },

    async finalize(handle) {
      if (handle.store !== "local_file") {
        return { bytes: 0, compressed: false };
      }
      const absPath = resolveWithin(basePath, handle.logRef);
      const stat = await fs.stat(absPath).catch(() => null);
      if (!stat) {
        if (degraded.delete(handle.logRef)) return { bytes: 0, compressed: false };
        throw notFound("Workspace operation log not found");
      }
      degraded.delete(handle.logRef);

      const hash = await sha256File(absPath);
      return {
        bytes: stat.size,
        sha256: hash,
        compressed: false,
      };
    },

    async read(handle, opts) {
      if (handle.store !== "local_file") {
        throw notFound("Workspace operation log not found");
      }
      const absPath = resolveWithin(basePath, handle.logRef);
      const offset = opts?.offset ?? 0;
      const limitBytes = opts?.limitBytes ?? 256_000;
      return readFileRange(absPath, offset, limitBytes);
    },
  };
}

let cachedStore: WorkspaceOperationLogStore | null = null;

export function workspaceOperationLogBasePath() {
  return process.env.WORKSPACE_OPERATION_LOG_BASE_PATH
    ?? path.resolve(resolvePaperclipInstanceRoot(), "data", "workspace-operation-logs");
}

let operationLogLedger: DirectoryByteLedger | null = null;

/** The hard byte cap on `data/workspace-operation-logs`, shared by appends and the oldest-first prune. */
export function workspaceOperationLogByteLedger() {
  operationLogLedger ??= createDirectoryByteLedger(workspaceOperationLogBasePath(), {
    maxBytes: () => readByteBudgetEnv("PAPERCLIP_WORKSPACE_OPERATION_LOGS_MAX_BYTES", DEFAULT_WORKSPACE_OPERATION_LOGS_MAX_BYTES),
  });
  return operationLogLedger;
}

export function getWorkspaceOperationLogStore() {
  if (cachedStore) return cachedStore;
  cachedStore = createLocalFileWorkspaceOperationLogStore(workspaceOperationLogBasePath(), { byteBudget: workspaceOperationLogByteLedger() });
  return cachedStore;
}

/** Remove the oldest workspace operation logs until the directory fits its byte budget. */
export function enforceWorkspaceOperationLogByteBudget() {
  return workspaceOperationLogByteLedger().enforce();
}

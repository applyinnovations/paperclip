import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * Oldest-first byte budget for a log directory.
 *
 * Log directories (`data/run-logs`, `data/workspace-operation-logs`) grow with
 * every run. Without a cap they eventually fill the volume they share with
 * worktrees and the database, and then every write fails. This helper walks a
 * directory, sums the regular files in it and removes the oldest ones (by
 * mtime) until the total fits the budget.
 *
 * Files written within `activeGraceMs` are treated as live (a run still
 * appending to its log) and are never removed, even when the budget is still
 * exceeded afterwards. Symlinks are never followed or removed.
 */
export type DirectoryByteBudgetResult = {
  root: string;
  maxBytes: number;
  totalBytes: number;
  remainingBytes: number;
  removedFiles: number;
  removedBytes: number;
  failedRemovals: number;
};

export const DEFAULT_LOG_ACTIVE_GRACE_MS = 10 * 60 * 1000;

type FileEntry = { path: string; bytes: number; mtimeMs: number };

async function collectFiles(root: string, out: FileEntry[]) {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) await collectFiles(target, out);
    else if (entry.isFile()) {
      const stat = await fs.lstat(target).catch(() => null);
      if (stat?.isFile()) out.push({ path: target, bytes: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
}

export async function enforceDirectoryByteBudget(root: string, options: {
  maxBytes: number;
  now?: Date;
  activeGraceMs?: number;
  /** Absolute paths that must never be removed (for example open log handles). */
  protect?: (filePath: string) => boolean;
}): Promise<DirectoryByteBudgetResult> {
  const result: DirectoryByteBudgetResult = {
    root, maxBytes: options.maxBytes, totalBytes: 0, remainingBytes: 0, removedFiles: 0, removedBytes: 0, failedRemovals: 0,
  };
  if (!(options.maxBytes > 0)) return result;
  const files: FileEntry[] = [];
  await collectFiles(root, files);
  result.totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  result.remainingBytes = result.totalBytes;
  if (result.totalBytes <= options.maxBytes) return result;
  const activeAfter = (options.now ?? new Date()).getTime() - (options.activeGraceMs ?? DEFAULT_LOG_ACTIVE_GRACE_MS);
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
  for (const file of files) {
    if (result.remainingBytes <= options.maxBytes) break;
    if (file.mtimeMs > activeAfter) break;
    if (options.protect?.(file.path)) continue;
    try {
      await fs.unlink(file.path);
      result.removedFiles += 1;
      result.removedBytes += file.bytes;
      result.remainingBytes -= file.bytes;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        result.remainingBytes -= file.bytes;
        continue;
      }
      result.failedRemovals += 1;
    }
  }
  return result;
}

const SIZE_UNITS: Record<string, number> = {
  "": 1, b: 1,
  k: 1024, kb: 1024, kib: 1024,
  m: 1024 ** 2, mb: 1024 ** 2, mib: 1024 ** 2,
  g: 1024 ** 3, gb: 1024 ** 3, gib: 1024 ** 3,
  t: 1024 ** 4, tb: 1024 ** 4, tib: 1024 ** 4,
};

/** Parse a byte size such as `1073741824`, `512MiB` or `2G`. Returns null when invalid. */
export function parseByteSize(raw: string | undefined | null): number | null {
  const match = raw?.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([a-z]*)$/);
  if (!match) return null;
  const unit = SIZE_UNITS[match[2]!];
  if (unit === undefined) return null;
  const value = Math.floor(Number(match[1]) * unit);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Read a byte budget from the environment. `0` disables the cap; an invalid value keeps the default. */
export function readByteBudgetEnv(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env) {
  return parseByteSize(env[name]) ?? fallback;
}

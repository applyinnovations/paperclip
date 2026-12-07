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
 * appending to its log) and are never removed. Pruning alone therefore cannot
 * bound a directory whose live files keep growing; writers enforce the hard cap
 * through `createDirectoryByteLedger`, which refuses appends that would exceed
 * the budget. Symlinks are never followed or removed.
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
  /** Prune down to this many bytes instead of `maxBytes` (headroom for later writes). */
  targetBytes?: number;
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
  const target = Math.min(options.maxBytes, Math.max(0, options.targetBytes ?? options.maxBytes));
  if (result.totalBytes <= target) return result;
  const activeAfter = (options.now ?? new Date()).getTime() - (options.activeGraceMs ?? DEFAULT_LOG_ACTIVE_GRACE_MS);
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
  for (const file of files) {
    if (result.remainingBytes <= target) break;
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

/**
 * Hard write admission for a byte-budgeted directory.
 *
 * Every writer asks `admit(bytes)` before appending. The ledger keeps a running
 * total (seeded by one directory scan and resynchronised by every prune). When
 * a write would exceed `maxBytes` it prunes the oldest closed files down to
 * `targetBytes`; if live files alone still fill the budget the write is refused
 * and the caller drops it. The directory therefore never grows past
 * `maxBytes` through admitted writers, however long a log keeps appending.
 *
 * Each admitted write is an outstanding reservation until the writer calls
 * `commit(bytes)` (the bytes are now on disk) or `release(bytes)` (they never
 * will be). A rescan sets the total to the scanned bytes plus every reservation
 * still outstanding plus everything committed while the scan ran, so an append
 * that is in flight across a prune is never forgotten. Counting a write that
 * the scan already saw a second time only makes the cap stricter.
 *
 * A refused write does not rescan the directory again until `pruneCooldownMs`
 * has passed, so a writer stuck at the cap costs no I/O per line.
 */
export type DirectoryByteLedger = {
  readonly maxBytes: number;
  /** Reserve `bytes` for one write. Every `true` must be followed by `commit` or `release`. */
  admit(bytes: number): Promise<boolean>;
  /** The admitted bytes are now on disk. */
  commit(bytes: number): void;
  /** Return bytes that were admitted but never written (for example a failed append). */
  release(bytes: number): void;
  /** Bytes admitted whose write has neither committed nor been released. */
  outstandingBytes(): number;
  /** Prune oldest-first to the budget and resynchronise the running total. */
  enforce(): Promise<DirectoryByteBudgetResult>;
  usedBytes(): number | null;
};

export function createDirectoryByteLedger(root: string, options: {
  maxBytes: number | (() => number);
  /** Fraction of the budget a prune leaves in use. Defaults to 0.9. */
  targetRatio?: number;
  activeGraceMs?: number;
  pruneCooldownMs?: number;
  protect?: (filePath: string) => boolean;
  now?: () => Date;
}): DirectoryByteLedger {
  const maxBytes = () => typeof options.maxBytes === "function" ? options.maxBytes() : options.maxBytes;
  const now = options.now ?? (() => new Date());
  const cooldownMs = options.pruneCooldownMs ?? 5_000;
  let used: number | null = null;
  let lastPruneAt = Number.NEGATIVE_INFINITY;
  let pruning: Promise<DirectoryByteBudgetResult> | null = null;
  // Admitted, not yet committed or released. Survives every rescan.
  let outstanding = 0;
  // Committed while a scan was running: the scan may have missed them.
  let committedDuringScan = 0;
  const take = (bytes: number) => {
    used! += bytes;
    outstanding += bytes;
    return true;
  };

  function prune(target?: number) {
    pruning ??= (async () => {
      const limit = maxBytes();
      committedDuringScan = 0;
      try {
        const result = await enforceDirectoryByteBudget(root, {
          maxBytes: limit, targetBytes: target ?? limit, now: now(), activeGraceMs: options.activeGraceMs, protect: options.protect,
        });
        // Reservations still in flight (admitted before or during the scan)
        // and writes that landed during the scan may or may not be in its
        // total. Count them again: over-counting only makes the cap stricter.
        used = result.remainingBytes + outstanding + committedDuringScan;
        return result;
      } finally {
        lastPruneAt = now().getTime();
        pruning = null;
      }
    })();
    return pruning;
  }

  return {
    get maxBytes() { return maxBytes(); },
    async admit(bytes) {
      const limit = maxBytes();
      if (!(limit > 0)) return true;
      if (bytes > limit) return false;
      // A failed scan refuses the write (fail closed) until the cooldown passes.
      if (used === null) {
        if (now().getTime() - lastPruneAt < cooldownMs) return false;
        if (!await prune().then(() => true, () => false) || used === null) return false;
      }
      if (used + bytes <= limit) return take(bytes);
      if (now().getTime() - lastPruneAt < cooldownMs) return false;
      await prune(Math.floor(limit * (options.targetRatio ?? 0.9))).catch(() => undefined);
      if (used + bytes <= limit) return take(bytes);
      return false;
    },
    commit(bytes) {
      outstanding = Math.max(0, outstanding - bytes);
      if (pruning) committedDuringScan += bytes;
    },
    release(bytes) {
      outstanding = Math.max(0, outstanding - bytes);
      if (used !== null) used = Math.max(0, used - bytes);
    },
    outstandingBytes: () => outstanding,
    enforce: () => prune(),
    usedBytes: () => used,
  };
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

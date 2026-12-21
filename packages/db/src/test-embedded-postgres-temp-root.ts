import fs from "node:fs";
import os from "node:os";

// Linux tmpfs filesystem magic from <linux/magic.h> (TMPFS_MAGIC).
const LINUX_TMPFS_MAGIC = 0x01021994;
const DEFAULT_SHM_DIR = "/dev/shm";
// A migrated template is ~90 MB and each active suite copies it; require
// generous free space before using /dev/shm so small container mounts (such as
// Docker/Kubernetes' default 64 MiB /dev/shm) safely fall back to os.tmpdir().
const MIN_TMPFS_FREE_BYTES = 512 * 1024 * 1024;

export type ResolveEmbeddedPostgresTempRootOptions = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  tmpdir?: () => string;
  statfsSync?: typeof fs.statfsSync;
  accessSync?: typeof fs.accessSync;
  shmDir?: string;
  minFreeBytes?: number;
};

/**
 * Picks the parent directory for embedded Postgres test templates and cluster
 * copies. On Linux with a disk-backed `/tmp`, uses `/dev/shm` when it is
 * writable tmpfs with >= 512 MiB free (or when forced via
 * `PAPERCLIP_TEST_POSTGRES_TMPFS=1`). Set `PAPERCLIP_TEST_POSTGRES_TMPFS=0` to
 * always use `os.tmpdir()`.
 */
export function resolveEmbeddedPostgresTempRoot(
  options: ResolveEmbeddedPostgresTempRootOptions = {},
): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const fallback = (options.tmpdir ?? os.tmpdir)();
  const mode = env.PAPERCLIP_TEST_POSTGRES_TMPFS?.trim().toLowerCase();
  if (mode === "0" || mode === "false" || mode === "off") return fallback;
  if (platform !== "linux") return fallback;

  const forceShm = mode === "1" || mode === "true" || mode === "on";
  // In auto mode, honor an explicit non-/tmp TMPDIR (such as a test's isolated
  // scratch directory or a caller-chosen temp root).
  const explicitTmpdir = env.TMPDIR?.trim();
  if (!forceShm && explicitTmpdir && explicitTmpdir !== "/tmp") return fallback;

  const statfs = options.statfsSync ?? fs.statfsSync;
  const access = options.accessSync ?? fs.accessSync;
  const shmDir = options.shmDir ?? DEFAULT_SHM_DIR;
  const minFreeBytes = options.minFreeBytes ?? MIN_TMPFS_FREE_BYTES;

  if (!forceShm) {
    try {
      if (Number(statfs(fallback).type) === LINUX_TMPFS_MAGIC) return fallback;
    } catch {
      // Fall through and inspect shmDir.
    }
  }

  try {
    access(shmDir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    const stats = statfs(shmDir);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    if (Number(stats.type) === LINUX_TMPFS_MAGIC && freeBytes >= minFreeBytes) {
      return shmDir;
    }
  } catch {
    // /dev/shm is unavailable or not writable; fall back to os.tmpdir().
  }
  return fallback;
}

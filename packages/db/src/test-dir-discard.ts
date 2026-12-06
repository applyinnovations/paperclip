import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Remove a stopped test cluster's directory without making suite teardown wait
// for the delete.
//
// A suite that truncates its tables before every test leaves a very large data
// directory. Each TRUNCATE gives every truncated table, index and TOAST table a
// new relation file. Postgres only unlinks the old files at the next
// checkpoint, and the immediate shutdown used for a discarded cluster runs
// none. `heartbeat/run-completion.test.ts` (180 tests) ends with about 416,000
// files under `base/`, against 3,800 in the template. Deleting them took 25-47 s
// on a loaded node, past vitest's 30 s hookTimeout, so the suite failed after
// every test had passed.
//
// The directory is renamed first, which is instant and frees the original path.
// A detached `rm -rf` (from PATH) then deletes it, outside the suite's hook. When the rename
// or the spawn is not possible (Windows, or a directory on another filesystem),
// `removeNow` deletes it in place as before.
export async function discardTestDirInBackground(
  dir: string,
  removeNow: (dir: string) => Promise<void>,
  options: { platform?: NodeJS.Platform; spawnRemove?: (target: string) => void } = {},
): Promise<void> {
  if ((options.platform ?? process.platform) === "win32") return removeNow(dir);
  const target = `${dir}.discard-${randomBytes(4).toString("hex")}`;
  try {
    await fs.promises.rename(dir, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    return removeNow(dir);
  }
  try {
    (options.spawnRemove ?? spawnDetachedRemove)(target);
  } catch {
    await removeNow(target);
  }
}

function spawnDetachedRemove(target: string): void {
  // The target is an absolute path under the OS temp directory that this
  // process created and has just renamed, so no other code holds it.
  if (!path.isAbsolute(target)) throw new Error("refusing to remove a relative path");
  // `rm` is resolved from PATH: the nix CI image has no /bin/rm. A missing
  // binary is reported asynchronously through "error", after this function has
  // returned, so that path falls back to an unawaited in-process delete rather
  // than leaking the directory.
  const child = spawn("rm", ["-rf", "--", target], { detached: true, stdio: "ignore" });
  child.on("error", () => {
    void fs.promises.rm(target, { recursive: true, force: true }).catch(() => {});
  });
  child.unref();
}

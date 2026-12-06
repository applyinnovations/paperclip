// Placeholder supervisor for paperclip-browser-sidecar (B1).
//
// The real supervisor, connect relay and guard proxy land in B3 and replace
// this directory; the image entrypoint (`node supervisor/index.mjs` under tini)
// stays the same. Until then this process deliberately starts no browser and
// opens no port: a Playwright endpoint on the pod's loopback without the guard
// and the relay in front of it would give pages and clients an unfiltered
// browser. It only reports that the sidecar is present and not serving yet,
// then idles until the pod stops it.
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";

const runDir = process.env.PAPERCLIP_BROWSER_RUN_DIR || "/run/paperclip-browser";

function log(event, fields = {}) {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), component: "supervisor", event, ...fields })}\n`);
}

let versions = null;
try {
  versions = JSON.parse(readFileSync("/opt/paperclip-browser/versions.json", "utf8"));
} catch (error) {
  log("versions_unreadable", { error: String(error) });
}

// Status file in the emptyDir the agent container mounts read-only. Written
// atomically (temp file + rename) so a reader never sees a partial file.
function writeStatus(state) {
  const status = { state, endpoint: null, pid: process.pid, versions, updatedAt: new Date().toISOString() };
  const target = join(runDir, "status.json");
  const temp = join(runDir, `.status.json.${process.pid}`);
  try {
    writeFileSync(temp, `${JSON.stringify(status)}\n`, { mode: 0o644 });
    renameSync(temp, target);
  } catch (error) {
    // Not fatal: without the shared mount (local `docker run`) there is
    // nothing to report to.
    log("status_unwritable", { path: target, error: error.code || String(error) });
  }
}

log("start", { placeholder: true, uid: process.getuid?.(), versions });
writeStatus("placeholder");

const idle = setInterval(() => {}, 1 << 30);
function stop(signal) {
  log("stop", { signal });
  clearInterval(idle);
  writeStatus("stopped");
  process.exit(0);
}
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

import { execFile } from "node:child_process";
import { join, posix, resolve } from "node:path";
import { promisify } from "node:util";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { readLocalAiCredentialFile } from "../local-ai-credential-file.js";

// Descriptor-confined credential access for remote reads and for local and remote cleanup.
// Every file is resolved inside one held descriptor for the home, never through its pathname:
// Linux walks /proc/self/fd/<dir>/<part> with O_DIRECTORY|O_NOFOLLOW (openat-style), so a
// symlink planted in, or swapped into, any ancestor is never followed. Darwin has no /proc and
// Node has no openat/unlinkat: this short-lived process chdirs to the home, proves its cwd is the
// directory an O_NOFOLLOW_ANY open resolves, and then works relative to that cwd. A swap after the
// proof cannot redirect it; a swap before it fails closed. Other platforms fail closed.
// Reads keep credentials private, bounded, and independent of the workspace.
const CREDENTIAL_SCRIPT = `
const fs = require('node:fs'), C = fs.constants;
const NOFOLLOW_ANY = 0x20000000; // Darwin sys/fcntl.h O_NOFOLLOW_ANY; not in fs.constants.
function name(value) {
  if (!value || value === '.' || value === '..' || value.includes('/')) throw Error('path');
  return value;
}
function withDirectory(path, use) {
  const parts = path.split('/').filter(Boolean);
  if (!path.startsWith('/') || parts.some(part => part === '.' || part === '..')) throw Error('path');
  if (process.platform === 'darwin') {
    process.chdir(path);
    const dir = fs.openSync(path, C.O_RDONLY | C.O_DIRECTORY | NOFOLLOW_ANY);
    try {
      const held = fs.fstatSync(dir), cwd = fs.statSync('.');
      if (held.dev !== cwd.dev || held.ino !== cwd.ino) throw Error('directory');
    } finally { fs.closeSync(dir); }
    return use('');
  }
  if (process.platform !== 'linux') throw Error('platform');
  let dir = fs.openSync('/', C.O_RDONLY | C.O_DIRECTORY);
  try {
    // Without procfs every walk step would fail with ENOENT, which cleanup must not mistake for a missing file.
    let proc;
    try { proc = fs.statSync('/proc/self/fd/' + dir); } catch { throw Error('procfs'); }
    const root = fs.fstatSync(dir);
    if (proc.dev !== root.dev || proc.ino !== root.ino) throw Error('procfs');
    for (const part of parts) {
      const next = fs.openSync('/proc/self/fd/' + dir + '/' + part, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
      fs.closeSync(dir);
      dir = next;
    }
    return use('/proc/self/fd/' + dir + '/');
  } finally { fs.closeSync(dir); }
}
function read(home, file) {
  const fd = withDirectory(home, dir => fs.openSync(dir + name(file), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK));
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.uid !== process.getuid() || (before.mode & 511) !== 384 || before.size > 65536) throw Error('credential');
    const bytes = Buffer.alloc(65537);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, size);
      if (!count) break;
      size += count;
    }
    const after = fs.fstatSync(fd);
    if (size > 65536 || ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some(key => before[key] !== after[key])) throw Error('credential');
    process.stdout.write(bytes.subarray(0, size).toString('base64'));
    bytes.fill(0);
  } finally { fs.closeSync(fd); }
}
function remove(home, files) {
  const ignoreMissing = error => { if (error.code !== 'ENOENT') throw error; };
  try {
    withDirectory(home, dir => files.map(name).forEach(file => {
      try { fs.unlinkSync(dir + file); } catch (error) { ignoreMissing(error); }
    }));
  } catch (error) { ignoreMissing(error); }
}
try {
  const [mode, home, ...files] = process.argv.slice(1);
  if (mode === 'read' && files.length === 1) read(home, files[0]);
  else if (mode === 'remove' && files.length) remove(home, files);
  else throw Error('mode');
} catch (error) {
  process.exitCode = error.code === 'ENOENT' ? 66 : 1;
}`;

const execFileAsync = promisify(execFile);

export function createNativeCredentialStore(input: {
  filename: "auth.json" | "acp_token.json" | "antigravity-oauth-token";
  localHome: string;
  remoteHome?: string;
  runner?: Pick<CommandManagedRuntimeRunner, "execute">;
}) {
  if (Boolean(input.remoteHome) !== Boolean(input.runner)) throw new Error("native_credential_store_target_unavailable");
  const names = [input.filename, "auth-refresh.json", "auth-refresh.json.tmp"];
  const read = async (name: string): Promise<string> => {
    if (!input.runner || !input.remoteHome) return readLocalAiCredentialFile(join(input.localHome, name));
    // Remote isolated-home preparation already requires Node. Read only on a refresh or retirement.
    const result = await input.runner.execute({ command: "node", args: ["-e", CREDENTIAL_SCRIPT, "read", posix.normalize(input.remoteHome), name], bypassSession: true, timeoutMs: 10_000 });
    if (result.exitCode !== 0 || result.timedOut) throw Object.assign(new Error("Native credential export unavailable"), {
      code: result.exitCode === 66 && !result.timedOut ? "ENOENT" : "INVALID_CREDENTIAL",
    });
    const encoded = result.stdout.trim(), bytes = Buffer.from(encoded, "base64");
    if (bytes.length > 65_536 || bytes.toString("base64") !== encoded) throw new Error("Native credential export invalid");
    return bytes.toString("utf8");
  };
  return {
    read: async () => {
      try { return await read(input.filename); }
      catch (error) {
        if (input.filename === "antigravity-oauth-token" || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return read("auth-refresh.json");
      }
    },
    remove: async () => {
      // A child process keeps the Darwin cwd confinement out of the server process; missing files are not an error.
      await execFileAsync(process.execPath, ["-e", CREDENTIAL_SCRIPT, "remove", resolve(input.localHome), ...names], { timeout: 10_000 })
        .catch(() => { throw new Error("Native credential cleanup failed"); });
      if (input.runner && input.remoteHome) {
        const result = await input.runner.execute({ command: "node", args: ["-e", CREDENTIAL_SCRIPT, "remove", posix.normalize(input.remoteHome), ...names], bypassSession: true, timeoutMs: 10_000 });
        if (result.exitCode !== 0 || result.timedOut) throw new Error("Native credential cleanup failed");
      }
    },
  };
}

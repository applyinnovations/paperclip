// One opt-in, owner-local usage read. No user message, saved conversation,
// personal transcript scan, fallback endpoint or direct provider credentials.
import { createHash } from "node:crypto";
import { writeFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const version = "0.3.328";
const root = dirname(fileURLToPath(import.meta.url));
const windows = { five_hour: 18_000, seven_day: 604_800 };
const plans = new Set(["pro", "max", "ultra", "team", "enterprise"]);

// Resolve only the reviewed SDK and bundled executable beside this script.
// No lookup through a repository, the current directory, PATH or NODE_PATH.
function packageFile(name, file) {
  const folder = join(root, "node_modules", "@anthropic-ai", name);
  const local = (entry) => {
    const path = realpathSync(join(folder, entry));
    if (!path.startsWith(root + sep)) throw Error();
    const st = statSync(path);
    if (!st.isFile() || st.uid !== process.geteuid() || st.mode & 0o022) throw Error();
    return path;
  };
  const pkg = JSON.parse(readFileSync(local("package.json"), "utf8"));
  if (pkg.name !== "@anthropic-ai/" + name || pkg.version !== version) throw Error();
  return local(file);
}

function report(data, observedAt) {
  if (data?.rate_limits_available !== true || !plans.has(data.subscription_type)) return null;
  const limits = {};
  for (const [period, seconds] of Object.entries(windows)) {
    const value = data.rate_limits?.[period];
    // Unlike an SDK rate_limit_event, this SDK control reply uses percentages.
    const used = value?.utilization;
    if (!Number.isFinite(used) || used < 0 || used > 100) continue;
    const reading = { used_percentage: used };
    if (value.resets_at != null) {
      if (typeof value.resets_at !== "string"
          || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value.resets_at)) continue;
      const reset = Math.floor(Date.parse(value.resets_at) / 1000);
      if (!Number.isFinite(reset) || reset <= observedAt || reset > observedAt + seconds + 60) continue;
      reading.resets_at = reset;
    }
    limits[period] = reading;
  }
  if (!Object.keys(limits).length) return null;
  return { source: "claude_sdk_usage", observedAt, rate_limits: limits };
}

async function read(mode) {
  const dir = statSync(root);
  if (dir.uid !== process.geteuid() || dir.mode & 0o077) throw Error();
  const home = userInfo().homedir;
  const env = { HOME: home, PATH: "/usr/bin:/bin", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  const executable = packageFile("claude-agent-sdk-" + process.platform + "-" + process.arch, "claude");
  const { query } = await import(pathToFileURL(packageFile("claude-agent-sdk", "sdk.mjs")).href);
  const cwd = mkdtempSync("/tmp/claude-owner-usage-");
  const abortController = new AbortController();
  let finish, session, deadline;
  const done = new Promise((resolve) => { finish = resolve; });
  // A string (even "") would send a user message. This iterator never yields.
  async function* noMessages() { await done; }
  try {
    session = query({
      prompt: noMessages(),
      options: {
        abortController, cwd, env, pathToClaudeCodeExecutable: executable,
        persistSession: false, tools: [], skills: [], plugins: [], settingSources: [],
        settings: { disableAllHooks: true, disableClaudeAiConnectors: true },
        strictMcpConfig: true, mcpServers: {}, permissionMode: "dontAsk",
        extraArgs: { "safe-mode": null }, stderr: () => {},
      },
    });
    const timeout = new Promise((_, reject) => {
      deadline = setTimeout(() => { abortController.abort(); reject(Error()); }, 15_000);
    });
    const init = await Promise.race([session.initializationResult(), timeout]);
    if (init?.account?.apiProvider !== "firstParty") return null;
    // A timer must never follow a profile switch to a different subscriber.
    // Keep the account fingerprint local. Do not include it in the report.
    const pin = join(root, ".owner-profile");
    let fingerprint;
    if (mode !== "--read") {
      const { email, organization } = init.account;
      if (typeof email !== "string" || !email.trim()) return null;
      fingerprint = createHash("sha256").update(JSON.stringify([email, organization ?? null])).digest("hex");
      if (mode === "--read-bound" && readFileSync(pin, "utf8") !== fingerprint) return null;
    }
    const result = await Promise.race([
      session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      timeout,
    ]);
    const reading = report(result, Math.floor(Date.now() / 1000));
    if (reading && mode === "--bind-owner") {
      writeFileSync(pin, fingerprint, { flag: "wx", mode: 0o600 });
    }
    return reading;
  } finally {
    clearTimeout(deadline);
    finish();
    try { session?.close(); } finally { rmSync(cwd, { recursive: true, force: true }); }
  }
}

// The only output is a sanitized record or a fixed failure category.
const output = process.stdout.write.bind(process.stdout);
const error = process.stderr.write.bind(process.stderr);
process.stdout.write = process.stderr.write = () => true;
if (process.argv.length !== 3 || !["--read", "--read-bound", "--bind-owner"].includes(process.argv[2])) {
  error("Explicit --read required\n");
  process.exitCode = 2;
} else {
  try {
    const result = await read(process.argv[2]);
    if (result) output(JSON.stringify(result) + "\n");
    else { error("Claude owner quota unavailable\n"); process.exitCode = 3; }
  } catch {
    error("Claude owner read failed\n");
    process.exitCode = 1;
  }
}

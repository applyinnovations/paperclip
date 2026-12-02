import {
  runAdapterExecutionTargetShellCommand,
  type AdapterExecutionTarget,
} from "./execution-target.js";

// A sandbox reaches Paperclip-managed MCP servers and the GitHub broker
// through the controller's in-cluster Service. While the controller is still
// starting (or restarting), that Service has no endpoint and every connect is
// refused. Agent CLIs connect to MCP servers once at session start and never
// reconnect, so a run launched into that window silently loses those tools for
// its whole session. Before launching the agent, wait (bounded) until each
// endpoint accepts a TCP connection from inside the sandbox; if one never does,
// the caller fails the run visibly instead of starting a crippled session.

export const DEFAULT_SANDBOX_ENDPOINT_WAIT_SEC = 300;
export const DEFAULT_SANDBOX_ENDPOINT_PROBE_INTERVAL_SEC = 2;
export const SANDBOX_ENDPOINT_UNREACHABLE_ERROR_CODE = "runtime_endpoint_unreachable";

const READY_EXIT = 0;
const UNREACHABLE_EXIT = 3;
const NO_PROBE_TOOL_EXIT = 4;
const SAFE_HOST = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0"]);

export interface SandboxEndpoint {
  readonly host: string;
  readonly port: number;
}

export type SandboxEndpointWaitResult =
  | { readonly status: "ready"; readonly endpoints: readonly SandboxEndpoint[] }
  | { readonly status: "skipped"; readonly reason: string }
  | { readonly status: "unreachable"; readonly unreachable: readonly string[]; readonly waitedSec: number };

/**
 * Distinct `host:port` pairs the sandbox must reach. Loopback hosts are local
 * bridges served inside the sandbox itself, and hosts that are not plain DNS
 * names or IPv4 addresses are not probed.
 */
export function sandboxEndpointsFromUrls(urls: ReadonlyArray<string | null | undefined>): SandboxEndpoint[] {
  const seen = new Map<string, SandboxEndpoint>();
  for (const raw of urls) {
    if (typeof raw !== "string" || raw.trim() === "") continue;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    const defaultPort = url.protocol === "https:" || url.protocol === "wss:" ? 443
      : url.protocol === "http:" || url.protocol === "ws:" ? 80 : null;
    if (defaultPort === null) continue;
    const host = url.hostname.toLowerCase();
    if (!SAFE_HOST.test(host) || LOOPBACK_HOSTS.has(host) || host.startsWith("127.")) continue;
    const port = url.port ? Number(url.port) : defaultPort;
    const key = `${host}:${port}`;
    if (!seen.has(key)) seen.set(key, { host, port });
  }
  return [...seen.values()];
}

/** POSIX sh script that waits until every endpoint accepts a TCP connection. */
export function buildSandboxEndpointWaitScript(input: {
  endpoints: readonly SandboxEndpoint[];
  waitSec: number;
  intervalSec: number;
}): string {
  for (const endpoint of input.endpoints) {
    if (!SAFE_HOST.test(endpoint.host) || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
      throw new Error(`Refusing to probe unsafe endpoint ${endpoint.host}:${endpoint.port}`);
    }
  }
  const targets = input.endpoints.map((e) => `${e.host}:${e.port}`).join(" ");
  const waitSec = Math.max(0, Math.floor(input.waitSec));
  const intervalSec = Math.max(1, Math.floor(input.intervalSec));
  // curl exit 6/7/28 mean resolve failure, refused, or connect timeout; any
  // other result (including an HTTP error) proves the TCP connect succeeded.
  return [
    "probe() {",
    "  if command -v curl >/dev/null 2>&1; then",
    "    curl -s -o /dev/null --connect-timeout 3 --max-time 5 \"http://$1:$2/\"",
    "    case $? in 6|7|28) return 1 ;; *) return 0 ;; esac",
    "  elif command -v node >/dev/null 2>&1; then",
    "    node -e 'const s=require(\"net\").connect({host:process.argv[1],port:Number(process.argv[2])});s.setTimeout(3000);s.on(\"connect\",()=>{s.destroy();process.exit(0)});s.on(\"timeout\",()=>process.exit(1));s.on(\"error\",()=>process.exit(1))' \"$1\" \"$2\"",
    "  elif command -v bash >/dev/null 2>&1; then",
    "    bash -c 'exec 3<>\"/dev/tcp/$0/$1\"' \"$1\" \"$2\" 2>/dev/null",
    "  else",
    `    exit ${NO_PROBE_TOOL_EXIT}`,
    "  fi",
    "}",
    `pending="${targets}"`,
    "start=$(date +%s)",
    "announced=",
    "while :; do",
    "  still=",
    "  for t in $pending; do probe \"${t%:*}\" \"${t##*:}\" || still=\"$still $t\"; done",
    "  pending=$still",
    "  waited=$(( $(date +%s) - start ))",
    "  if [ -z \"$pending\" ]; then",
    "    [ -n \"$announced\" ] && echo \"[paperclip] Paperclip endpoints reachable after ${waited}s.\"",
    `    exit ${READY_EXIT}`,
    "  fi",
    `  if [ "$waited" -ge ${waitSec} ]; then echo "paperclip-endpoints-unreachable:$pending"; exit ${UNREACHABLE_EXIT}; fi`,
    "  if [ -z \"$announced\" ]; then",
    `    echo "[paperclip] Waiting up to ${waitSec}s for Paperclip endpoints to accept connections:$pending"`,
    "    announced=1",
    "  fi",
    `  sleep ${intervalSec}`,
    "done",
  ].join("\n");
}

export async function waitForSandboxEndpoints(input: {
  runId: string;
  target: AdapterExecutionTarget | null | undefined;
  urls: ReadonlyArray<string | null | undefined>;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  waitSec?: number;
  intervalSec?: number;
  runShell?: typeof runAdapterExecutionTargetShellCommand;
}): Promise<SandboxEndpointWaitResult> {
  const target = input.target;
  if (target?.kind !== "remote" || target.transport !== "sandbox") {
    return { status: "skipped", reason: "not_sandbox" };
  }
  const endpoints = sandboxEndpointsFromUrls(input.urls);
  if (endpoints.length === 0) return { status: "skipped", reason: "no_endpoints" };
  const waitSec = input.waitSec ?? DEFAULT_SANDBOX_ENDPOINT_WAIT_SEC;
  const script = buildSandboxEndpointWaitScript({
    endpoints,
    waitSec,
    intervalSec: input.intervalSec ?? DEFAULT_SANDBOX_ENDPOINT_PROBE_INTERVAL_SEC,
  });
  const runShell = input.runShell ?? runAdapterExecutionTargetShellCommand;
  let result: Awaited<ReturnType<typeof runAdapterExecutionTargetShellCommand>>;
  try {
    result = await runShell(input.runId, target, script, {
      cwd: target.remoteCwd,
      // The probe needs no run credentials.
      env: {},
      // Each probe is capped at 5s per endpoint; leave room for the last round.
      timeoutSec: waitSec + 10 + endpoints.length * 6,
      onLog: async (stream, chunk) => {
        const visible = chunk.split("\n").filter((line) => !line.startsWith("paperclip-endpoints-unreachable:")).join("\n");
        if (visible.trim()) await input.onLog(stream, visible.endsWith("\n") ? visible : `${visible}\n`);
      },
    });
  } catch (error) {
    // The probe could not run at all; it proves nothing about the endpoints,
    // so do not block the run on it.
    await input.onLog("stderr", `[paperclip] Could not check Paperclip endpoint reachability from the sandbox: ${error instanceof Error ? error.message : String(error)}\n`);
    return { status: "skipped", reason: "probe_failed" };
  }
  if (result.exitCode === READY_EXIT && !result.timedOut) return { status: "ready", endpoints };
  if (result.exitCode === UNREACHABLE_EXIT || result.timedOut) {
    const marker = /paperclip-endpoints-unreachable:([^\n]*)/.exec(result.stdout ?? "");
    const unreachable = marker?.[1]?.trim().split(/\s+/).filter(Boolean)
      ?? endpoints.map((e) => `${e.host}:${e.port}`);
    return { status: "unreachable", unreachable, waitedSec: waitSec };
  }
  const reason = result.exitCode === NO_PROBE_TOOL_EXIT ? "no_probe_tool" : "probe_failed";
  await input.onLog("stderr", `[paperclip] Could not check Paperclip endpoint reachability from the sandbox (${reason}); continuing.\n`);
  return { status: "skipped", reason };
}

export function sandboxEndpointUnreachableMessage(result: Extract<SandboxEndpointWaitResult, { status: "unreachable" }>): string {
  return `Paperclip endpoints ${result.unreachable.join(", ")} did not accept connections from the sandbox within ${result.waitedSec}s, ` +
    "so the agent was not started: its Paperclip MCP servers and GitHub broker would have been unavailable for the whole session. " +
    "The Paperclip server is likely still starting or restarting.";
}

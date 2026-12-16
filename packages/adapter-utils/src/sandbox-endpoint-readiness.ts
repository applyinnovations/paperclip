import {
  runAdapterExecutionTargetShellCommand,
  type AdapterExecutionTarget,
} from "./execution-target.js";
import type { AdapterExecutionResult } from "./types.js";

// A sandbox reaches Paperclip-managed MCP servers and the GitHub broker
// through the controller's in-cluster Service. While the controller is still
// starting (or restarting), that Service has no endpoint and every connect is
// refused. Agent CLIs connect to MCP servers once at session start and never
// reconnect, so a run launched into that window silently loses those tools for
// its whole session. Before launching the agent, wait (bounded) until each
// endpoint accepts a TCP connection from inside the sandbox. If one never does,
// or reachability cannot be established at all, the caller fails the run
// visibly instead of starting a crippled session.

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
  | { readonly status: "unreachable"; readonly unreachable: readonly string[]; readonly waitedSec: number }
  | { readonly status: "probe_failed"; readonly reason: string; readonly detail: string; readonly attempts: number };

/**
 * True for Kubernetes cluster-internal Service DNS names (`*.svc.cluster.local`,
 * `*.cluster.local`, `*.svc`) that only resolve inside Kubernetes pods.
 */
export function isClusterLocalHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/\.+$/, "");
  return (
    normalized === "cluster.local" ||
    normalized.endsWith(".cluster.local") ||
    normalized.endsWith(".svc")
  );
}

/**
 * Only sandboxes running inside the Kubernetes cluster can resolve and reach
 * cluster-internal Service DNS names (`*.svc.cluster.local`). Off-cluster
 * sandbox providers (e.g. `mac-lanes`, `daytona`, `e2b`) run outside the
 * cluster network and reach Paperclip through the `127.0.0.1` callback bridge.
 */
export function sandboxTargetCanReachClusterLocal(
  target: AdapterExecutionTarget | null | undefined,
): boolean {
  return (
    target?.kind === "remote" &&
    target.transport === "sandbox" &&
    target.providerKey?.trim().toLowerCase() === "kubernetes"
  );
}

/**
 * Distinct `host:port` pairs the sandbox must reach. Loopback hosts are local
 * bridges served inside the sandbox itself, and hosts that are not plain DNS
 * names or IPv4 addresses are not probed.
 */
export function sandboxEndpointsFromUrls(
  urls: ReadonlyArray<string | null | undefined>,
  options: { includeClusterLocal?: boolean } = {},
): SandboxEndpoint[] {
  const includeClusterLocal = options.includeClusterLocal ?? true;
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
    if (!includeClusterLocal && isClusterLocalHost(host)) continue;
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
  // The probe must test a direct TCP connect. Proxy settings inherited from
  // the sandbox would let a proxy answer (e.g. HTTP 502) for a destination that
  // refuses connections, so clear them and tell curl not to use one.
  // curl counts as proof only with positive evidence of a connection: a
  // non-zero TCP connect time (%{time_connect}) and the peer address
  // (%{remote_ip}), both of which stay empty/zero unless a socket connected.
  // That evidence wins over the exit code, so an endpoint that accepts but is
  // slow to answer (exit 28 from --max-time) still counts as reachable. `-q`
  // ignores any .curlrc, which could otherwise make curl fail before it
  // connects. Without that evidence, exit 6/7/28 mean resolve failure,
  // refused, or connect timeout. Any other curl failure proves nothing, so the
  // next tool is tried, and if there is none the script fails (never reports
  // ready) so the caller retries and then fails the run visibly.
  return [
    "unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY no_proxy NO_PROXY",
    "probe_curl() {",
    "  out=$(curl -q -s -o /dev/null -w '%{time_connect} %{remote_ip}' --noproxy '*' --connect-timeout 3 --max-time 5 \"http://$1:$2/\" 2>/dev/null)",
    "  rc=$?",
    "  tc=${out%% *}; ip=${out#* }",
    "  case $tc in *[1-9]*) [ -n \"$ip\" ] && [ \"$ip\" != \"$out\" ] && return 0 ;; esac",
    "  case $rc in 6|7|28) return 1 ;; esac",
    "  curl_failure=\"curl exited $rc without connecting\"",
    "  return 2",
    "}",
    "probe() {",
    "  if command -v curl >/dev/null 2>&1; then",
    "    probe_curl \"$1\" \"$2\"",
    "    rc=$?",
    "    [ \"$rc\" -ne 2 ] && return $rc",
    "  fi",
    "  if command -v node >/dev/null 2>&1; then",
    "    node -e 'const s=require(\"net\").connect({host:process.argv[1],port:Number(process.argv[2])});s.setTimeout(3000);s.on(\"connect\",()=>{s.destroy();process.exit(0)});s.on(\"timeout\",()=>process.exit(1));s.on(\"error\",()=>process.exit(1))' \"$1\" \"$2\"",
    "  elif command -v bash >/dev/null 2>&1; then",
    "    bash -c 'exec 3<>\"/dev/tcp/$0/$1\"' \"$1\" \"$2\" 2>/dev/null",
    "  elif command -v nc >/dev/null 2>&1; then",
    "    nc -z -w 3 \"$1\" \"$2\" >/dev/null 2>&1",
    "  else",
    "    echo \"[paperclip] No working TCP probe in the sandbox${curl_failure:+ ($curl_failure)}.\" >&2",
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

function noProbeToolDetail(stderr: string | undefined): string {
  const curlFailure = /\((curl exited \d+ without connecting)\)/.exec(stderr ?? "")?.[1];
  return curlFailure
    ? `the sandbox has no working TCP probe: ${curlFailure} and none of node, bash or nc is available`
    : "the sandbox has none of curl, node, bash or nc";
}

type ShellResult = Awaited<ReturnType<typeof runAdapterExecutionTargetShellCommand>>;

export async function waitForSandboxEndpoints(input: {
  runId: string;
  target: AdapterExecutionTarget | null | undefined;
  urls: ReadonlyArray<string | null | undefined>;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  waitSec?: number;
  intervalSec?: number;
  runShell?: typeof runAdapterExecutionTargetShellCommand;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<SandboxEndpointWaitResult> {
  const target = input.target;
  if (target?.kind !== "remote" || target.transport !== "sandbox") {
    return { status: "skipped", reason: "not_sandbox" };
  }
  const allEndpoints = sandboxEndpointsFromUrls(input.urls);
  if (allEndpoints.length === 0) return { status: "skipped", reason: "no_endpoints" };
  const endpoints = sandboxTargetCanReachClusterLocal(target)
    ? allEndpoints
    : allEndpoints.filter((endpoint) => !isClusterLocalHost(endpoint.host));
  if (endpoints.length === 0) {
    return { status: "skipped", reason: "cluster_local_only_off_cluster_sandbox" };
  }
  const waitSec = Math.max(0, Math.floor(input.waitSec ?? DEFAULT_SANDBOX_ENDPOINT_WAIT_SEC));
  const intervalSec = Math.max(1, Math.floor(input.intervalSec ?? DEFAULT_SANDBOX_ENDPOINT_PROBE_INTERVAL_SEC));
  const runShell = input.runShell ?? runAdapterExecutionTargetShellCommand;
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + waitSec * 1000;

  // A failed sandbox exec proves nothing about the endpoints, so it cannot
  // count as ready. Retry it within the same bound, then fail visibly.
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const remainingSec = Math.max(0, Math.ceil((deadline - now()) / 1000));
    let result: ShellResult | null = null;
    let failure: { reason: string; detail: string } | null = null;
    try {
      result = await runShell(input.runId, target, buildSandboxEndpointWaitScript({ endpoints, waitSec: remainingSec, intervalSec }), {
        cwd: target.remoteCwd,
        // The probe needs no run credentials.
        env: {},
        // Each probe is capped at 5s per endpoint; leave room for the last round.
        timeoutSec: remainingSec + 10 + endpoints.length * 6,
        onLog: async (stream, chunk) => {
          const visible = chunk.split("\n").filter((line) => !line.startsWith("paperclip-endpoints-unreachable:")).join("\n");
          if (visible.trim()) await input.onLog(stream, visible.endsWith("\n") ? visible : `${visible}\n`);
        },
      });
    } catch (error) {
      failure = { reason: "exec_error", detail: error instanceof Error ? error.message : String(error) };
    }
    if (result) {
      if (result.exitCode === READY_EXIT && !result.timedOut) return { status: "ready", endpoints };
      if (result.exitCode === UNREACHABLE_EXIT || result.timedOut) {
        const marker = /paperclip-endpoints-unreachable:([^\n]*)/.exec(result.stdout ?? "");
        const unreachable = marker?.[1]?.trim().split(/\s+/).filter(Boolean)
          ?? endpoints.map((e) => `${e.host}:${e.port}`);
        return { status: "unreachable", unreachable, waitedSec: waitSec };
      }
      if (result.exitCode === NO_PROBE_TOOL_EXIT) {
        // Not transient: the sandbox image has no way to open a TCP connection.
        return {
          status: "probe_failed",
          reason: "no_probe_tool",
          detail: noProbeToolDetail(result.stderr),
          attempts,
        };
      }
      const stderr = (result.stderr ?? "").trim().split("\n").slice(-3).join(" ").slice(0, 300);
      failure = {
        reason: "unexpected_exit",
        detail: `probe exited with ${result.exitCode ?? result.signal ?? "no status"}${stderr ? `: ${stderr}` : ""}`,
      };
    }
    const failed = failure ?? { reason: "unexpected_exit", detail: "probe returned no result" };
    const left = deadline - now();
    if (left <= 0) return { status: "probe_failed", ...failed, attempts };
    await input.onLog(
      "stderr",
      `[paperclip] Could not check Paperclip endpoint reachability from the sandbox (${failed.detail}); retrying.\n`,
    );
    await sleep(Math.min(intervalSec * 1000, left));
  }
}

export function sandboxEndpointUnreachableMessage(result: Extract<SandboxEndpointWaitResult, { status: "unreachable" }>): string {
  return `Paperclip endpoints ${result.unreachable.join(", ")} did not accept connections from the sandbox within ${result.waitedSec}s, ` +
    "so the agent was not started: its Paperclip MCP servers and GitHub broker would have been unavailable for the whole session. " +
    "The Paperclip server is likely still starting or restarting.";
}

export function sandboxEndpointProbeFailedMessage(result: Extract<SandboxEndpointWaitResult, { status: "probe_failed" }>): string {
  return `Could not confirm from the sandbox that the Paperclip endpoints accept connections (${result.reason}: ${result.detail}; ` +
    `${result.attempts} attempt${result.attempts === 1 ? "" : "s"}), so the agent was not started: ` +
    "its Paperclip MCP servers and GitHub broker might have been unavailable for the whole session.";
}

/**
 * The run result to return instead of launching the agent, or null when the
 * agent may launch (endpoints ready, or no sandbox endpoints to wait for).
 */
export function sandboxEndpointWaitFailure(result: SandboxEndpointWaitResult): AdapterExecutionResult | null {
  if (result.status === "ready" || result.status === "skipped") return null;
  const errorMessage = result.status === "unreachable"
    ? sandboxEndpointUnreachableMessage(result)
    : sandboxEndpointProbeFailedMessage(result);
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    errorMessage,
    errorCode: SANDBOX_ENDPOINT_UNREACHABLE_ERROR_CODE,
    resultJson: {
      stopReason: SANDBOX_ENDPOINT_UNREACHABLE_ERROR_CODE,
      endpointCheck: result.status,
      ...(result.status === "unreachable"
        ? { unreachableEndpoints: [...result.unreachable] }
        : { probeFailure: result.reason }),
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    },
  };
}

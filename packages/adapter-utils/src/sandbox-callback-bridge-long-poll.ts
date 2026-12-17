// Fork seam (APP-4889): in-sandbox long-poll + folded request read for the
// `queue_v1` sandbox callback bridge. `sandbox-callback-bridge.ts` only adds
// the optional `waitForJsonFiles` client method, delegates polling through
// `pollBridgeRequests`, and consumes prefetched size/body when present.

export const DEFAULT_BRIDGE_LONG_POLL_WAIT_MS = 8_000;
export const DEFAULT_BRIDGE_LONG_POLL_MAX_BATCH_INLINE_BYTES = 4 * 1024 * 1024;

const BRIDGE_POLL_START_MARKER = "__PAPERCLIP_BRIDGE_POLL_START__";
const BRIDGE_POLL_ITEM_MARKER = "__PAPERCLIP_BRIDGE_POLL_ITEM__";
const BRIDGE_POLL_ITEM_END_MARKER = "__PAPERCLIP_BRIDGE_POLL_ITEM_END__";
const BRIDGE_POLL_END_MARKER = "__PAPERCLIP_BRIDGE_POLL_END__";

export interface SandboxCallbackBridgeWaitOptions {
  /** Maximum time to wait inside the sandbox before returning empty. */
  waitMs: number;
  /** Local polling interval inside the sandbox shell loop. */
  pollIntervalMs: number;
  /** Maximum envelope byte size to read per file. */
  maxEnvelopeBytes: number;
  /** Request filenames currently guarded on the host so the sandbox loop skips them. */
  excludeFileNames?: readonly string[];
  /** Cap total folded request bytes read in one batch exec; larger files defer to readTextFile. */
  maxBatchInlineBytes?: number;
}

export interface SandboxCallbackBridgePolledFile {
  fileName: string;
  /** Byte size measured inside the sandbox during the wait exec, when available. */
  size?: number;
  /** UTF-8 request envelope text folded into the wait exec, when available. */
  raw?: string;
}

export interface BridgeLongPollQueueClientLike {
  listJsonFiles(remotePath: string): Promise<string[]>;
  waitForJsonFiles?(
    remotePath: string,
    options: SandboxCallbackBridgeWaitOptions,
  ): Promise<SandboxCallbackBridgePolledFile[]>;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function formatPosixSleepSeconds(ms: number): string {
  const clampedMs = Math.max(10, Math.trunc(ms));
  const formatted = (clampedMs / 1000).toFixed(3).replace(/\.?0+$/, "");
  return formatted.length > 0 ? formatted : "0.01";
}

/**
 * Bound the in-sandbox wait strictly below the worker's iteration timeout,
 * watchdog threshold, and optional client command timeout so an idle long-poll
 * always returns cleanly with headroom for exec round-trip overhead.
 */
export function computeBridgeLongPollWaitMs(input: {
  iterationTimeoutMs: number;
  watchdogTimeoutMs: number;
  pollIntervalMs: number;
  clientTimeoutMs?: number | null;
}): number {
  const iterationCap = input.iterationTimeoutMs > 2_500
    ? input.iterationTimeoutMs - 2_000
    : Math.floor(input.iterationTimeoutMs * 0.5);
  const watchdogCap = input.watchdogTimeoutMs > 4_000
    ? Math.floor(input.watchdogTimeoutMs * 0.5)
    : Math.floor(input.watchdogTimeoutMs * 0.4);
  const clientCap = input.clientTimeoutMs != null && Number.isFinite(input.clientTimeoutMs) && input.clientTimeoutMs > 0
    ? (input.clientTimeoutMs > 2_500 ? input.clientTimeoutMs - 2_000 : Math.floor(input.clientTimeoutMs * 0.5))
    : Number.POSITIVE_INFINITY;
  const bounded = Math.min(DEFAULT_BRIDGE_LONG_POLL_WAIT_MS, iterationCap, watchdogCap, clientCap);
  return bounded >= Math.max(10, input.pollIntervalMs) ? bounded : 0;
}

/**
 * Cap an already-chosen waitMs against a command-managed client's own exec timeout.
 */
export function capBridgeWaitMsForClientTimeout(waitMs: number, clientTimeoutMs: number): number {
  if (!Number.isFinite(waitMs) || waitMs <= 0) return 0;
  const clientCap = clientTimeoutMs > 2_500
    ? clientTimeoutMs - 2_000
    : Math.floor(clientTimeoutMs * 0.5);
  return Math.max(0, Math.min(Math.trunc(waitMs), clientCap));
}

function buildExcludeCaseLine(excludeFileNames?: readonly string[]): string | null {
  if (!excludeFileNames || excludeFileNames.length === 0) return null;
  const unique = [...new Set(excludeFileNames.filter((name) => name.length > 0))];
  if (unique.length === 0) return null;
  const patterns = unique.map(shellQuote).join("|");
  return `case "$name" in ${patterns}) continue ;; esac`;
}

/**
 * Build a pure POSIX `sh` script that waits inside the sandbox until at least
 * one non-excluded `.json` request file exists in `remotePath` (or `waitMs`
 * elapses), then emits each ready file's name, byte size, and bounded base64
 * content in the same exec.
 */
export function buildBridgeLongPollScript(
  remotePath: string,
  options: SandboxCallbackBridgeWaitOptions,
): string {
  const maxBytes = Math.max(0, Math.trunc(options.maxEnvelopeBytes));
  const headBytes = maxBytes + 1;
  const batchBudget = Math.max(
    0,
    Math.trunc(options.maxBatchInlineBytes ?? DEFAULT_BRIDGE_LONG_POLL_MAX_BATCH_INLINE_BYTES),
  );
  const stepMs = Math.max(25, Math.min(Math.trunc(options.pollIntervalMs) || 100, 500));
  const waitMs = Math.max(0, Math.trunc(options.waitMs));
  const maxChecks = waitMs > 0 ? Math.max(1, Math.floor(waitMs / stepMs)) : 0;
  const excludeLine = buildExcludeCaseLine(options.excludeFileNames);

  const lines: string[] = [
    `dir=${shellQuote(remotePath)}`,
    `max_bytes=${maxBytes}`,
    `head_bytes=${headBytes}`,
    `batch_budget=${batchBudget}`,
    "file_size() {",
    '  stat -c %s "$1" 2>/dev/null || stat -f %z "$1" 2>/dev/null || wc -c < "$1" 2>/dev/null | tr -d "[:space:]"',
    "}",
  ];

  if (maxChecks > 0) {
    lines.push(
      "has_ready() {",
      '  [ -d "$dir" ] || return 1',
      '  for file in "$dir"/*.json; do',
      '    [ -f "$file" ] || continue',
      '    name=$(basename "$file")',
      ...(excludeLine ? [`    ${excludeLine}`] : []),
      "    return 0",
      "  done",
      "  return 1",
      "}",
      "had_dir=0",
      'if [ -d "$dir" ]; then had_dir=1; fi',
      "i=0",
      "while ! has_ready; do",
      '  if [ "$had_dir" -eq 1 ] && [ ! -d "$dir" ]; then break; fi',
      `  if [ "$i" -ge ${maxChecks} ]; then break; fi`,
      `  sleep ${formatPosixSleepSeconds(stepMs)}`,
      "  i=$((i + 1))",
      "done",
    );
  }

  lines.push(
    `printf '%s\\n' ${shellQuote(BRIDGE_POLL_START_MARKER)}`,
    "total_bytes=0",
    "inlined_count=0",
    'if [ -d "$dir" ]; then',
    '  for file in "$dir"/*.json; do',
    '    [ -f "$file" ] || continue',
    '    name=$(basename "$file")',
    ...(excludeLine ? [`    ${excludeLine}`] : []),
    '    size=$(file_size "$file")',
    `    case "$size" in ''|*[!0-9]*) continue ;; esac`,
    '    if [ "$size" -gt "$max_bytes" ]; then',
    `      printf '%s OVERSIZE %s %s\\n' ${shellQuote(BRIDGE_POLL_ITEM_MARKER)} "$size" "$name"`,
    `      printf '%s OK\\n' ${shellQuote(BRIDGE_POLL_ITEM_END_MARKER)}`,
    "      continue",
    "    fi",
    "    next_total=$((total_bytes + size))",
    '    if [ "$size" -gt "$batch_budget" ] || { [ "$inlined_count" -gt 0 ] && [ "$next_total" -gt "$batch_budget" ]; }; then',
    `      printf '%s DEFERRED %s %s\\n' ${shellQuote(BRIDGE_POLL_ITEM_MARKER)} "$size" "$name"`,
    `      printf '%s OK\\n' ${shellQuote(BRIDGE_POLL_ITEM_END_MARKER)}`,
    "      continue",
    "    fi",
    `    printf '%s OK %s %s\\n' ${shellQuote(BRIDGE_POLL_ITEM_MARKER)} "$size" "$name"`,
    '    head -c "$head_bytes" "$file" 2>/dev/null | base64',
    '    if [ -f "$file" ]; then',
    `      printf '\\n%s OK\\n' ${shellQuote(BRIDGE_POLL_ITEM_END_MARKER)}`,
    "    else",
    `      printf '\\n%s MISSING\\n' ${shellQuote(BRIDGE_POLL_ITEM_END_MARKER)}`,
    "    fi",
    "    total_bytes=$next_total",
    "    inlined_count=$((inlined_count + 1))",
    "  done",
    "fi",
    `printf '%s\\n' ${shellQuote(BRIDGE_POLL_END_MARKER)}`,
  );

  return lines.join("\n");
}

const ITEM_HEADER_RE = new RegExp(`^${BRIDGE_POLL_ITEM_MARKER} (OK|OVERSIZE|DEFERRED) (\\d+) (.+)$`);
const ITEM_END_RE = new RegExp(`^${BRIDGE_POLL_ITEM_END_MARKER} (OK|MISSING)$`);

/**
 * Parse stdout emitted by {@link buildBridgeLongPollScript}.
 */
export function parseBridgeLongPollOutput(
  stdout: string,
  maxEnvelopeBytes: number,
): SandboxCallbackBridgePolledFile[] {
  const lines = stdout.split(/\r?\n/);
  const startIndex = lines.indexOf(BRIDGE_POLL_START_MARKER);
  const endIndex = lines.lastIndexOf(BRIDGE_POLL_END_MARKER);
  if (startIndex < 0 || endIndex < startIndex) {
    throw new Error("Sandbox callback bridge long-poll returned unparseable output.");
  }

  const items: SandboxCallbackBridgePolledFile[] = [];
  let idx = startIndex + 1;
  while (idx < endIndex) {
    const line = lines[idx] ?? "";
    idx += 1;
    if (line.length === 0) continue;
    const header = ITEM_HEADER_RE.exec(line);
    if (!header) {
      throw new Error("Sandbox callback bridge long-poll returned malformed item header.");
    }
    const status = header[1] as "OK" | "OVERSIZE" | "DEFERRED";
    const size = Number(header[2]);
    const fileName = header[3] ?? "";
    const bodyLines: string[] = [];
    let endStatus: "OK" | "MISSING" | null = null;
    while (idx < endIndex) {
      const nextLine = lines[idx] ?? "";
      idx += 1;
      const endMatch = ITEM_END_RE.exec(nextLine);
      if (endMatch) {
        endStatus = endMatch[1] as "OK" | "MISSING";
        break;
      }
      if (nextLine.length > 0) {
        bodyLines.push(nextLine);
      }
    }
    if (endStatus === null) {
      throw new Error("Sandbox callback bridge long-poll returned truncated item.");
    }
    if (endStatus === "MISSING") {
      continue;
    }
    if (status === "OVERSIZE" || size > maxEnvelopeBytes) {
      items.push({ fileName, size });
      continue;
    }
    if (status === "DEFERRED") {
      items.push({ fileName, size });
      continue;
    }
    const b64 = bodyLines.join("").replace(/\s+/g, "");
    const bytes = b64.length > 0 ? Buffer.from(b64, "base64") : Buffer.alloc(0);
    if (bytes.length > maxEnvelopeBytes) {
      items.push({ fileName, size: bytes.length });
      continue;
    }
    if (bytes.length !== size) {
      // File size changed between stat and head while still under the limit;
      // defer to the normal fileSize + readTextFile path.
      items.push({ fileName });
      continue;
    }
    items.push({ fileName, size, raw: bytes.toString("utf8") });
  }

  return items.sort((left, right) => left.fileName.localeCompare(right.fileName));
}

/**
 * Poll for ready requests via `waitForJsonFiles` when the client supports
 * in-sandbox long-poll, falling back to non-blocking `listJsonFiles` for
 * filesystem and test double clients.
 */
export async function pollBridgeRequests(
  client: BridgeLongPollQueueClientLike,
  requestsDir: string,
  options: SandboxCallbackBridgeWaitOptions,
): Promise<SandboxCallbackBridgePolledFile[]> {
  if (client.waitForJsonFiles) {
    return await client.waitForJsonFiles(requestsDir, options);
  }
  const fileNames = await client.listJsonFiles(requestsDir);
  return fileNames.map((fileName) => ({ fileName }));
}

import { readFileSync, statSync } from "node:fs";
import { normalizeAgentUrlKey } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";

/**
 * Operator-configured, off-by-default grants for the strictly read-only
 * viewer-context inbox audit API (`/api/viewer-audit/companies/:targetCompanyId/...`).
 *
 * PAPERCLIP_VIEWER_AUDIT_GRANTS_FILE names a JSON file:
 *   {
 *     "grants": [
 *       {
 *         "callerCompanyId": "<uuid>",
 *         "callerAgentUrlKeys": ["verifier"],
 *         "viewerUserId": "<userId>",
 *         "targetCompanyIds": ["<uuid>", "..."]
 *       }
 *     ]
 *   }
 *
 * When the env var is unset or blank, the capability is disabled and fails
 * closed (404). When set, an invalid or unreadable file refuses server startup.
 * After startup, the file is re-read when its stat signature changes (one
 * `stat` per lookup) so ConfigMap updates apply without a restart; a later
 * invalid edit keeps the last good grants and logs once per change.
 */
export const VIEWER_AUDIT_GRANTS_FILE_ENV = "PAPERCLIP_VIEWER_AUDIT_GRANTS_FILE";

export type ViewerAuditGrant = {
  callerCompanyId: string;
  callerAgentUrlKeys: ReadonlySet<string>;
  viewerUserId: string;
  targetCompanyIds: ReadonlySet<string>;
};

export type ViewerAuditGrantsConfigResult =
  | { status: "disabled" }
  | { status: "invalid"; error: string }
  | { status: "enabled"; grants: readonly ViewerAuditGrant[] };

export type ViewerAuditGrantsState =
  | { enabled: false }
  | { enabled: true; grants: readonly ViewerAuditGrant[] };

const GRANT_KEYS = new Set([
  "callerCompanyId",
  "callerAgentUrlKeys",
  "viewerUserId",
  "targetCompanyIds",
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate the parsed contents of PAPERCLIP_VIEWER_AUDIT_GRANTS_FILE. */
export function parseViewerAuditGrantsFile(document: unknown): ViewerAuditGrantsConfigResult {
  const invalid = (error: string): ViewerAuditGrantsConfigResult => ({
    status: "invalid",
    error: `${VIEWER_AUDIT_GRANTS_FILE_ENV}: ${error}`,
  });
  if (!isRecord(document) || !Array.isArray(document.grants)) {
    return invalid('expected an object with a "grants" array');
  }
  const extraRootKeys = Object.keys(document).filter((key) => key !== "grants");
  if (extraRootKeys.length > 0) return invalid(`unknown key "${extraRootKeys[0]}"`);
  if (document.grants.length === 0) return invalid("list at least one grant, or unset the variable");

  const grants: ViewerAuditGrant[] = [];
  for (const [index, entry] of document.grants.entries()) {
    const at = `grants[${index}]`;
    if (!isRecord(entry)) return invalid(`${at} must be an object`);
    const unknown = Object.keys(entry).find((key) => !GRANT_KEYS.has(key));
    if (unknown) return invalid(`${at} has unknown key "${unknown}"`);

    const callerCompanyId =
      typeof entry.callerCompanyId === "string" ? entry.callerCompanyId.trim().toLowerCase() : "";
    if (!UUID.test(callerCompanyId)) {
      return invalid(`${at}.callerCompanyId must be a valid UUID`);
    }

    const rawAgents = Array.isArray(entry.callerAgentUrlKeys) ? entry.callerAgentUrlKeys : [];
    const normalizedAgents = rawAgents.map((key) =>
      typeof key === "string" ? normalizeAgentUrlKey(key) : null,
    );
    if (
      rawAgents.length === 0 ||
      normalizedAgents.some((key, i) => key === null || key !== rawAgents[i])
    ) {
      return invalid(
        `${at}.callerAgentUrlKeys must list canonical agent URL keys (lowercase, dashes), for example "verifier"`,
      );
    }

    const viewerUserId =
      typeof entry.viewerUserId === "string" ? entry.viewerUserId.trim() : "";
    if (!viewerUserId || viewerUserId !== entry.viewerUserId) {
      return invalid(`${at}.viewerUserId must be a non-empty user ID string without leading or trailing whitespace`);
    }

    const targetCompanyIds = Array.isArray(entry.targetCompanyIds)
      ? entry.targetCompanyIds.map((id) => (typeof id === "string" ? id.trim().toLowerCase() : ""))
      : [];
    if (targetCompanyIds.length === 0 || !targetCompanyIds.every((id) => UUID.test(id))) {
      return invalid(`${at}.targetCompanyIds must list one or more company UUIDs`);
    }

    grants.push({
      callerCompanyId,
      callerAgentUrlKeys: new Set(normalizedAgents as string[]),
      viewerUserId,
      targetCompanyIds: new Set(targetCompanyIds),
    });
  }
  return { status: "enabled", grants };
}

export function readViewerAuditGrantsConfig(
  env: NodeJS.ProcessEnv = process.env,
  readConfigFile: (file: string) => string = (file) => readFileSync(file, "utf8"),
): ViewerAuditGrantsConfigResult {
  const file = env[VIEWER_AUDIT_GRANTS_FILE_ENV]?.trim() ?? "";
  if (!file) return { status: "disabled" };
  let text: string;
  try {
    text = readConfigFile(file);
  } catch {
    return { status: "invalid", error: `${VIEWER_AUDIT_GRANTS_FILE_ENV}: cannot read ${file}` };
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return { status: "invalid", error: `${VIEWER_AUDIT_GRANTS_FILE_ENV}: ${file} is not valid JSON` };
  }
  return parseViewerAuditGrantsFile(document);
}

/**
 * Fail closed before serving: an invalid or unreadable file throws.
 * Messages name files, never their contents.
 */
export function checkViewerAuditGrantsConfigAtStartup(
  env: NodeJS.ProcessEnv = process.env,
  deps: {
    readConfigFile?: (file: string) => string;
  } = {},
): { status: "disabled" } | { status: "enabled"; grantCount: number } {
  const result = readViewerAuditGrantsConfig(env, deps.readConfigFile);
  if (result.status === "disabled") return result;
  if (result.status === "invalid") {
    throw new Error(`Viewer audit grants configuration is invalid: ${result.error}`);
  }
  return { status: "enabled", grantCount: result.grants.length };
}

export function viewerAuditGrantMatches(
  grant: ViewerAuditGrant,
  input: {
    callerCompanyId: string;
    callerAgentUrlKey: string;
    targetCompanyId: string;
    viewerUserId: string;
  },
): boolean {
  return (
    grant.callerCompanyId === input.callerCompanyId.trim().toLowerCase() &&
    grant.callerAgentUrlKeys.has(input.callerAgentUrlKey) &&
    grant.targetCompanyIds.has(input.targetCompanyId.trim().toLowerCase()) &&
    grant.viewerUserId === input.viewerUserId
  );
}

export function viewerAuditGrantsAllow(
  grants: readonly ViewerAuditGrant[],
  input: {
    callerCompanyId: string;
    callerAgentUrlKey: string;
    targetCompanyId: string;
    viewerUserId: string;
  },
): boolean {
  return grants.some((grant) => viewerAuditGrantMatches(grant, input));
}

type ViewerAuditGrantsFileDeps = {
  /** Identity of the file's current contents, or null when it can't be read. */
  statConfigFile?: (file: string) => string | null;
  readConfigFile?: (file: string) => string;
  logError?: (message: string) => void;
};

function statSignature(file: string): string | null {
  try {
    const stat = statSync(file);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return null;
  }
}

/**
 * Configured grants, re-read whenever the file changes (one `stat` per call).
 * Returns `{ enabled: false }` when the env var is unset so routes fail closed
 * with 404. A later invalid or unreadable file keeps the last good grants and
 * logs once per change.
 */
export function createViewerAuditGrantsSource(
  env: NodeJS.ProcessEnv = process.env,
  deps: ViewerAuditGrantsFileDeps = {},
): () => ViewerAuditGrantsState {
  const statConfigFile = deps.statConfigFile ?? statSignature;
  const logError = deps.logError ?? ((message: string) => logger.error(message));
  let current: { file: string; signature: string | null; grants: readonly ViewerAuditGrant[] } | null = null;
  return (): ViewerAuditGrantsState => {
    const file = env[VIEWER_AUDIT_GRANTS_FILE_ENV]?.trim() ?? "";
    if (!file) return { enabled: false };
    const signature = statConfigFile(file);
    if (current && current.file === file && current.signature === signature) {
      return { enabled: true, grants: current.grants };
    }
    const result = readViewerAuditGrantsConfig(env, deps.readConfigFile);
    if (result.status === "enabled") {
      if (current) {
        logger.info({ grantCount: result.grants.length }, `${VIEWER_AUDIT_GRANTS_FILE_ENV}: reloaded`);
      }
      current = { file, signature, grants: result.grants };
    } else {
      logError(
        `${VIEWER_AUDIT_GRANTS_FILE_ENV}: keeping the last good grants: ${result.status === "invalid" ? result.error : "disabled"}`,
      );
      current = { file, signature, grants: current?.grants ?? [] };
    }
    return { enabled: true, grants: current.grants };
  };
}

let defaultSource: (() => ViewerAuditGrantsState) | null = null;

/** Grants configured for this process; see createViewerAuditGrantsSource. */
export function configuredViewerAuditGrants(): ViewerAuditGrantsState {
  defaultSource ??= createViewerAuditGrantsSource();
  return defaultSource();
}

export function resetViewerAuditGrantsCacheForTests(): void {
  defaultSource = null;
}

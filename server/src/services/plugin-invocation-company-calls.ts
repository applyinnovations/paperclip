/**
 * Which worker→host calls act on company data (xlab patch
 * `.xlab/patches/plugin-company-less-calls-outside-invocation.md`, APP-3729).
 *
 * `dispatchWorkerRequest` refuses a call whose invocation scope is missing or
 * unknown only when this returns true. A company-less call (`http.fetch`,
 * `metrics.write`, instance-scoped state, `githubApp.verifyWebhook`,
 * `githubApp.recordPushEvidence`) carries no company or agent authority, so a
 * scheduled job or background loop may make one while another invocation is
 * in flight, as it could before upstream #22973.
 */

/**
 * Methods that take their company from the invocation scope when the params
 * name none: every `resolveRequiredCompanyId` caller in the SDK's
 * `host-client-factory.ts`. `plugin-invocation-company-calls.test.ts` checks
 * this list against that file, so a new caller there fails the test until it
 * is added here.
 */
export const COMPANY_CONTEXT_METHODS: ReadonlySet<string> = new Set([
  "config.get",
  "secrets.resolve",
  "githubApp.getInstallationToken",
  "githubApp.getApprovalsToken",
  "githubApp.listBranchUpdates",
  "projects.resolveGitCredential",
  "projects.getInstanceSecrets",
  "projects.readSnapshots",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Whether a worker→host call acts on company data: it names a company (or all
 * companies, as the SDK gate's `requestedCompanyScope` reads them) or takes
 * its company from the invocation scope.
 */
export function requiresCompanyContext(method: string, params: unknown): boolean {
  if (method === "companies.list" || COMPANY_CONTEXT_METHODS.has(method)) return true;
  if (!isRecord(params)) return false;
  if (hasNonEmptyString(params.companyId) || params.scopeKind === "company") return true;
  return method === "events.subscribe" && isRecord(params.filter) && hasNonEmptyString(params.filter.companyId);
}

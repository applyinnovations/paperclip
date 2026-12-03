import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import { isUuidLike, type GitHubTokenProfile } from "@paperclipai/shared";
import {
  agents,
  heartbeatRuns,
  issues,
  projects,
  runIdentityContexts,
  type Db,
} from "@paperclipai/db";
import { forbidden } from "../errors.js";
import { captureRunCompletionIdentity, captureRunIdentity, type RunIdentityContext } from "./run-identity.js";
import {
  agentGitHubTokenProfile,
  buildGitAuthInvocation,
  resolveManagedGitHubCredential,
} from "./git-credentials.js";
import { secretService } from "./secrets.js";
import { githubAppInstallationTokenSource } from "./github-app-installation-credentials.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";
import { isLowTrustQuarantined } from "./source-trust.js";

export type GitHubCredentialSummary = {
  status: "available" | "absent" | "unavailable";
  source?: "personal" | "dedicated" | "app";
  login?: string;
  reason?: string;
  connectionId?: string;
  grantId?: string;
  authenticationMode?: "managed" | "host" | "anonymous";
  tokenProfile?: GitHubTokenProfile;
};

type GitHubCredentialRun = Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "agentId" | "nativeIssueId" | "contextSnapshot">;

/** A raw GitHub token cannot enforce the low-trust read-only tool boundary. */
async function allowsGitHubCredentialExport(
  db: Db,
  run: GitHubCredentialRun,
) {
  const issueId =
    run.contextSnapshot?.issueId ??
    run.contextSnapshot?.taskId ??
    run.nativeIssueId;
  if (
    issueId !== undefined &&
    issueId !== null &&
    (typeof issueId !== "string" || !isUuidLike(issueId))
  )
    return false;
  const [agent] = await db
    .select({ companyId: agents.companyId, permissions: agents.permissions })
    .from(agents)
    .where(
      and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)),
    );
  if (!agent) return false;
  const [issue] =
    typeof issueId === "string"
      ? await db
          .select({
            companyId: issues.companyId,
            projectId: issues.projectId,
            executionPolicy: issues.executionPolicy,
            sourceTrust: issues.sourceTrust,
          })
          .from(issues)
          .where(
            and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)),
          )
      : [];
  if (issueId !== undefined && issueId !== null && !issue) return false;
  if (isLowTrustQuarantined(issue?.sourceTrust)) return false;
  const projectId = issue?.projectId ?? run.contextSnapshot?.projectId;
  if (
    projectId !== undefined &&
    projectId !== null &&
    (typeof projectId !== "string" || !isUuidLike(projectId))
  )
    return false;
  const [project] =
    typeof projectId === "string"
      ? await db
          .select({
            companyId: projects.companyId,
            executionWorkspacePolicy: projects.executionWorkspacePolicy,
          })
          .from(projects)
          .where(
            and(
              eq(projects.id, projectId),
              eq(projects.companyId, run.companyId),
            ),
          )
      : [];
  if (projectId !== undefined && projectId !== null && !project) return false;
  return (
    resolveCoreTrustPreset({
      companyId: run.companyId,
      agent,
      project,
      issue,
      run: {
        companyId: run.companyId,
        executionPolicy: run.contextSnapshot?.executionPolicy,
      },
    }).kind === "standard"
  );
}

async function saveGitHubSummary(
  db: Db,
  context: RunIdentityContext,
  summary: GitHubCredentialSummary,
) {
  if (isDeepStrictEqual(context.github, JSON.parse(JSON.stringify(summary)))) return;
  await db
    .update(runIdentityContexts)
    .set({ github: summary })
    .where(eq(runIdentityContexts.id, context.id));
}

/**
 * No company secrets or ambient credentials are consulted by this path. When no managed
 * identity is configured for the run, an operator-configured GitHub App installation (allow-
 * listed per company) may supply a short-lived installation token instead.
 *
 * An agent with a down-scoped token profile (`review`, `read-only`) only ever receives a GitHub
 * App token minted with that profile's permissions. Personal and dedicated connection tokens
 * cannot be down-scoped, so they are never handed to such an agent: without an App it gets none.
 */
export async function resolveGitHubOperationCredentials(
  db: Db,
  input: {
    companyId: string;
    agentId: string;
    runId: string;
  },
  deps: GitHubCredentialDeps = {},
) {
  const { run, context } = await captureRunIdentity(db, input, { readScope: "github_credentials" });
  if (!context) throw forbidden("This run predates managed GitHub credentials");
  return resolveCapturedGitHubCredentials(db, run, context, deps);
}

export async function resolveGitHubCompletionCredentials(
  db: Db,
  input: { companyId: string; issueId: string; runId: string },
) {
  const [source] = await db.select({ agentId: heartbeatRuns.agentId })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId),
    eq(heartbeatRuns.nativeIssueId, input.issueId))).limit(1);
  if (!source) throw forbidden("GitHub completion requires the bound task run");
  const { run, context } = await captureRunCompletionIdentity(db, { ...input, agentId: source.agentId });
  if (!run.activeIdentityContextId && !context) return { status: "absent" as const, env: {} as Record<string, string> };
  if (!context || context.companyId !== run.companyId || context.status !== "accepted") {
    throw forbidden("GitHub completion requires the run's accepted identity");
  }
  return resolveCapturedGitHubCredentials(db, run, context);
}

type GitHubCredentialDeps = {
  githubApp?: Pick<ReturnType<typeof githubAppInstallationTokenSource>, "resolve">;
};

async function resolveCapturedGitHubCredentials(
  db: Db,
  run: GitHubCredentialRun,
  context: RunIdentityContext,
  deps: GitHubCredentialDeps = {},
) {
  let summary: GitHubCredentialSummary;
  let env: Record<string, string> = {};
  // A sponsored guest's responsible person is an internal accountability field,
  // not authorization to export that person's (or a dedicated bot's) token.
  // Re-read every policy source for each operation, including a run's retained
  // boundary after task policy edits. Deny before touching the credential store.
  if (!(await allowsGitHubCredentialExport(db, run))) {
    summary = {
      status: "unavailable",
      reason:
        "GitHub credentials are not available to low-trust or unverified executions; use authorized read-only tools.",
    };
    await saveGitHubSummary(db, context, summary);
    return {
      identityContextId: context.id,
      revision: context.revision,
      ...summary,
      env,
    };
  }
  const tokenProfile = await agentGitHubTokenProfile(db, run.companyId, run.agentId);
  const githubApp = deps.githubApp ?? githubAppInstallationTokenSource();
  const appSummary = async (): Promise<GitHubCredentialSummary> => {
    const app = await githubApp.resolve(run.companyId, { profile: tokenProfile });
    if (app.status === "available") {
      env = buildGitAuthInvocation(app.credential).env;
      return {
        status: "available",
        source: "app",
        login: app.credential.githubIdentity?.login,
        authenticationMode: "managed",
        tokenProfile,
      };
    }
    if (app.status === "unavailable") return { status: "unavailable", source: "app", reason: app.error, tokenProfile };
    if (tokenProfile !== "write") {
      // "unavailable", not "absent": absent lets git fall back to full-access legacy tokens.
      return {
        status: "unavailable",
        source: "app",
        reason: `This agent's GitHub token profile is "${tokenProfile}", which needs the company's GitHub App; no App is configured`,
        tokenProfile,
      };
    }
    return { status: "absent", source: "personal", reason: "No GitHub identity connected", tokenProfile };
  };
  try {
    if (tokenProfile !== "write") {
      summary = await appSummary();
    } else {
      const resolved = await resolveManagedGitHubCredential(
        db,
        secretService(db),
        run.companyId,
        {
          agentId: run.agentId,
          heartbeatRunId: run.id,
          allowStandingDelegation: false,
          responsibleUserId:
            context?.cause === "company_default"
              ? null
              : (context?.responsibleUserId ?? null),
          issueId:
            typeof run.contextSnapshot?.issueId === "string"
              ? run.contextSnapshot.issueId
              : null,
        },
      );
      if (resolved.credential) {
        summary = {
          status: "available",
          source: resolved.credential.identitySource,
          login: resolved.credential.githubIdentity?.login,
          connectionId: resolved.credential.connectionId,
          grantId: resolved.credential.grantId,
          authenticationMode: "managed",
          tokenProfile,
        };
        env = buildGitAuthInvocation(resolved.credential).env;
      } else if (!resolved.configured) {
        summary = await appSummary();
      } else {
        summary = {
          status: "unavailable",
          source: resolved.identitySource ?? "personal",
          reason: resolved.error ?? "No GitHub identity connected",
        };
      }
    }
  } catch {
    // Provider/secret errors can contain sensitive response bodies. Never persist them.
    summary = {
      status: "unavailable",
      reason: "GitHub credentials are temporarily unavailable",
    };
  }
  if (context) await saveGitHubSummary(db, context, summary);
  return {
    identityContextId: context?.id ?? null,
    revision: context?.revision ?? null,
    ...summary,
    env,
  };
}

import type { Db } from "@paperclipai/db";
import { forbidden, unprocessable } from "../errors.js";
import { buildGitAuthInvocation, type GitRemoteAuthProvider } from "./git-credentials.js";
import { ghFetch } from "./github-fetch.js";
import { normalizeProjectRepositoryUrl } from "./project-repositories.js";

type Run = { companyId: string; agentId: string; runId: string };

// Reserve a separate namespace from numeric GitHub catalog IDs. Old servers
// fail closed on these IDs, and null continues to mean anonymous publication.
export const runRepositoryPrefix = "run-github:";
export function isRunRepository(id: string | null) {
  return id?.startsWith(runRepositoryPrefix) === true;
}

const accessDenied = () => forbidden("GitHub repository access unavailable. Check the URL and grant this run's GitHub App or managed connection read access, then retry prepare_repository.");

// Metadata visibility alone doesn't authorize cloning. Probe Git read access
// without downloading objects, following redirects or invoking host helpers.
async function canClone(url: string, token?: string) {
  const response = await ghFetch(url + ".git/info/refs?service=git-upload-pack", {
    redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: {
      "Git-Protocol": "version=2",
      ...(token ? { Authorization: "Basic " + Buffer.from("x-access-token:" + token).toString("base64") } : {}),
    },
  });
  await response.body?.cancel();
  if ([401, 403, 404].includes(response.status)) return false;
  if (!response.ok || response.headers.get("content-type") !== "application/x-git-upload-pack-advertisement") {
    throw unprocessable("GitHub could not verify repository access. Retry prepare_repository later.");
  }
  return true;
}

async function managedCredential(db: Db, run: Run, url: string) {
  // Never fall back to a host PAT or company secret for an arbitrary URL.
  const { resolveGitHubOperationCredentials } = await import("./github-operation-credentials.js");
  const result = await resolveGitHubOperationCredentials(db, {
    companyId: run.companyId, agentId: run.agentId, runId: run.runId,
  });
  const token = result.env.GH_TOKEN;
  if (result.status !== "available" || !token || !await canClone(url, token)) throw accessDenied();
  return { token, source: result.source === "app" ? "github_app" as const : "managed_connection" as const, secretName: null };
}

export async function authorizeTaskRepositoryUrl(db: Db, repoUrl: string, run: Run | null) {
  const { url } = normalizeProjectRepositoryUrl(repoUrl);
  if (await canClone(url)) return null;
  if (!run) throw accessDenied();
  await managedCredential(db, run, url);
  return runRepositoryPrefix + url.toLowerCase();
}

export async function taskRepositoryAuth(db: Db, run: Run, source: {
  repoUrl: string; catalogRepositoryId: string | null;
}, catalogAuth: GitRemoteAuthProvider): Promise<GitRemoteAuthProvider> {
  const { repoUrl, catalogRepositoryId } = source;
  if (catalogRepositoryId && !isRunRepository(catalogRepositoryId)) return catalogAuth;
  const { url } = normalizeProjectRepositoryUrl(repoUrl);
  // Check even when Git can adopt an existing checkout without calling the provider.
  const credential = catalogRepositoryId ? await managedCredential(db, run, url)
    : { token: "", source: "managed_connection" as const, secretName: null };
  const auth = buildGitAuthInvocation(credential);
  auth.env = { ...auth.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  return async remote => {
    if (remote !== url) throw accessDenied();
    return auth;
  };
}

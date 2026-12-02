import { execFile as execFileCallback } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { GitHubTokenProfile } from "@paperclipai/shared";
import type { GitRemoteAuthProvider } from "./git-credentials.js";

const execFile = promisify(execFileCallback);

/**
 * Persist a worktree's work in progress to GitHub before Paperclip leaves it
 * idle or evicts it.
 *
 * Uncommitted or unpushed work used to keep a ~300 MB checkout on the local
 * volume indefinitely, because nothing else could reproduce it. This helper
 * commits the dirty tree (`wip(<ISSUE>): ...`) and pushes HEAD to the issue's
 * own branch, or to `wip/<ISSUE>-<sha>` when that push is rejected. Once HEAD
 * is on the remote, the worktree is reproducible from the shared `.git` store
 * and GitHub, so the expiration path can remove it and restore it on resume.
 *
 * Guards, in order:
 * - Only `write` GitHub token profiles push. `review` and `read-only` roles are
 *   skipped; the caller falls back to a compact local restore point.
 * - A worktree mid-merge/rebase/cherry-pick/bisect is left untouched.
 * - Paths that look like secrets (`.env`, private keys, credential files),
 *   files above GitHub's 50 MB soft limit, and added lines that match
 *   well-known token formats abort the commit and unstage everything.
 * - Repository hooks run (`pre-commit`, `commit-msg`, `pre-push`); a hook
 *   failure aborts and unstages.
 * - The base branch is never pushed to.
 */
export type WorkspaceWipReason = "blocked" | "run_ended" | "idle_eviction" | "watermark_eviction";

export type WorkspaceWipOutcome =
  | "already_on_remote"
  | "pushed"
  | "pushed_wip_branch"
  | "committed_push_failed"
  | "push_failed"
  | "skipped_read_only"
  | "skipped_git_operation"
  | "skipped_branch_mismatch"
  | "skipped_secret"
  | "skipped_large_file"
  | "skipped_unverified_history"
  | "commit_rejected"
  | "failed";

export type WorkspaceWipResult = {
  outcome: WorkspaceWipOutcome;
  committed: boolean;
  headSha: string | null;
  remoteRef: string | null;
  detail: string | null;
};

export type WorkspaceWipInput = {
  cwd: string;
  repoUrl: string;
  branchName: string;
  baseRef?: string | null;
  issueIdentifier: string | null;
  tokenProfile: GitHubTokenProfile;
  reason: WorkspaceWipReason;
  resolveGitAuth: GitRemoteAuthProvider;
  signal?: AbortSignal;
  now?: Date;
};

export const WIP_COMMIT_AUTHOR = { name: "Paperclip", email: "paperclip-wip@users.noreply.github.com" } as const;
const MAX_WIP_FILE_BYTES = 50 * 1024 * 1024;
/** Outgoing commits inspected before a push; a longer unpublished range is refused rather than pushed unchecked. */
export const MAX_WIP_OUTGOING_COMMITS = 500;

const SECRET_PATH_PATTERNS: RegExp[] = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|ppk|asc|gpg|kdbx)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.(npmrc|pypirc|netrc|git-credentials|htpasswd)$/i,
  /^(credentials|service-account|secrets?)(\.[a-z]+)?\.json$/i,
  /\.tfstate(\.backup)?$/i,
];
const SAFE_ENV_TEMPLATE = /^\.env\.(example|sample|template|defaults)$/i;

const SECRET_CONTENT_PATTERNS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/,
  /\bsk-(proj-)?[A-Za-z0-9]{32,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/,
];

export function isSecretLikePath(file: string) {
  const base = path.posix.basename(file.replaceAll("\\", "/"));
  if (SAFE_ENV_TEMPLATE.test(base)) return false;
  return SECRET_PATH_PATTERNS.some(pattern => pattern.test(base));
}

export function findSecretLikeAddedLine(diff: string) {
  for (const line of diff.split("\n")) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    if (SECRET_CONTENT_PATTERNS.some(pattern => pattern.test(line))) return true;
  }
  return false;
}

export function wipBranchName(issueIdentifier: string | null, headSha: string) {
  const key = (issueIdentifier ?? "workspace").replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  return `wip/${key}-${headSha.slice(0, 12)}`;
}

function wipCommitMessage(input: Pick<WorkspaceWipInput, "issueIdentifier" | "reason">) {
  const scope = input.issueIdentifier ?? "workspace";
  const why: Record<WorkspaceWipReason, string> = {
    blocked: "issue blocked",
    run_ended: "run ended with uncommitted work",
    idle_eviction: "idle worktree eviction",
    watermark_eviction: "disk watermark eviction",
  };
  return [`wip(${scope}): persist uncommitted work (${why[input.reason]})`,
    "Paperclip committed this automatically so the worktree can be evicted from local disk and restored from GitHub."];
}

const GIT_IN_PROGRESS_MARKERS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer"];

function result(outcome: WorkspaceWipOutcome, extra: Partial<WorkspaceWipResult> = {}): WorkspaceWipResult {
  return { outcome, committed: false, headSha: null, remoteRef: null, detail: null, ...extra };
}

function errorDetail(error: unknown) {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === "string" && stderr.trim() ? stderr : error instanceof Error ? error.message : String(error);
  // Never echo URLs with credentials or long hook output back into logs.
  return text.replace(/https?:\/\/[^\s@]+@/g, "https://***@").slice(0, 500);
}

type Git = (args: string[], options?: { maxBuffer?: number }) => Promise<string>;

/**
 * Apply the secret-path, secret-content and size guards to every commit HEAD
 * would publish. `exclude` lists commits just verified on the destination
 * (tips listed by an authenticated `ls-remote` of it); everything reachable
 * from HEAD but not from them is outgoing. Local remote-tracking refs are not
 * trusted: they can belong to another remote or outlive a deleted branch.
 */
export async function inspectOutgoingHistory(git: Git, exclude: string[]): Promise<WorkspaceWipResult | null> {
  const range = ["HEAD", "--not", ...exclude, "--"];
  const commits = (await git(["rev-list", `--max-count=${MAX_WIP_OUTGOING_COMMITS + 1}`, ...range])).split("\n").filter(Boolean);
  if (commits.length === 0) return null;
  if (commits.length > MAX_WIP_OUTGOING_COMMITS) {
    return result("skipped_unverified_history", { detail: `more than ${MAX_WIP_OUTGOING_COMMITS} unpublished commits` });
  }
  // Merges are compared with their first parent so content they bring in is
  // inspected too (over-inspecting already published content is harmless).
  const logArgs = ["log", "--no-color", "--no-ext-diff", "--no-renames", "--diff-merges=first-parent", "--diff-filter=ACMRT"];
  const paths = (await git([...logArgs, "--name-only", "--format=", "-z", ...range])).split("\0").map(file => file.trim()).filter(Boolean);
  const secretPath = paths.find(isSecretLikePath);
  if (secretPath) return result("skipped_secret", { detail: `unpublished commit adds secret-like path ${secretPath}` });
  const patch = await git([...logArgs, "-p", "-U0", "--text", "--format=", ...range], { maxBuffer: 256 * 1024 * 1024 });
  if (findSecretLikeAddedLine(patch)) return result("skipped_secret", { detail: "an unpublished commit adds lines matching a credential pattern" });
  // Blobs at or above the limit are omitted from the object walk and printed as `~<sha>`.
  const objects = await git(["rev-list", "--objects", `--filter=blob:limit=${MAX_WIP_FILE_BYTES + 1}`, "--filter-print-omitted", ...range],
    { maxBuffer: 256 * 1024 * 1024 });
  const large = objects.split("\n").find(line => line.startsWith("~"));
  if (large) return result("skipped_large_file", { detail: `unpublished blob ${large.slice(1, 13)} exceeds ${MAX_WIP_FILE_BYTES} bytes` });
  return null;
}

export async function persistWorkspaceWip(input: WorkspaceWipInput): Promise<WorkspaceWipResult> {
  if (input.tokenProfile !== "write") return result("skipped_read_only", { detail: `token profile ${input.tokenProfile}` });
  const baseEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const git = async (args: string[], options: { env?: Record<string, string>; configArgs?: string[]; maxBuffer?: number } = {}) => {
    const { stdout } = await execFile("git", [...(options.configArgs ?? []), "-c", "core.fsmonitor=false", "-C", input.cwd, ...args], {
      timeout: 120_000, signal: input.signal, maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
      env: { ...baseEnv, ...options.env },
    });
    return stdout;
  };
  try {
    const gitDir = (await git(["rev-parse", "--absolute-git-dir"])).trim();
    for (const marker of GIT_IN_PROGRESS_MARKERS) {
      if (await fs.lstat(path.join(gitDir, marker)).then(() => true, () => false)) {
        return result("skipped_git_operation", { detail: marker });
      }
    }
    const branch = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim();
    if (!branch || branch !== input.branchName) return result("skipped_branch_mismatch", { detail: branch || "detached HEAD" });

    let committed = false;
    const status = await git(["status", "--porcelain=v1", "--untracked-files=all", "-z"]);
    if (status.length > 0) {
      await git(["add", "-A"]);
      const unstage = () => git(["reset", "-q"]).catch(() => undefined);
      const staged = (await git(["diff", "--cached", "--name-only", "--no-renames", "-z", "--diff-filter=ACMRT"]))
        .split("\0").filter(Boolean);
      const secretPath = staged.find(isSecretLikePath);
      if (secretPath) {
        await unstage();
        return result("skipped_secret", { detail: `secret-like path ${secretPath}` });
      }
      for (const file of staged) {
        const stat = await fs.lstat(path.join(input.cwd, file)).catch(() => null);
        if (stat?.isFile() && stat.size > MAX_WIP_FILE_BYTES) {
          await unstage();
          return result("skipped_large_file", { detail: file });
        }
      }
      const diff = await git(["diff", "--cached", "-U0", "--no-color", "--no-ext-diff", "--text"], { maxBuffer: 256 * 1024 * 1024 });
      if (findSecretLikeAddedLine(diff)) {
        await unstage();
        return result("skipped_secret", { detail: "added lines match a credential pattern" });
      }
      if (staged.length > 0 || diff.length > 0) {
        const [subject, body] = wipCommitMessage(input);
        try {
          await git(["-c", `user.name=${WIP_COMMIT_AUTHOR.name}`, "-c", `user.email=${WIP_COMMIT_AUTHOR.email}`,
            "commit", "-q", "-m", subject!, "-m", body!]);
          committed = true;
        } catch (error) {
          await unstage();
          return result("commit_rejected", { detail: errorDetail(error) });
        }
      }
    }

    const headSha = (await git(["rev-parse", "HEAD"])).trim();
    const auth = await input.resolveGitAuth(input.repoUrl);
    const remoteEnv = { ...auth?.env };
    const configArgs = auth?.configArgs ?? [];
    const issueRef = `refs/heads/${input.branchName}`;
    const baseBranch = input.baseRef?.replace(/^(refs\/heads\/|refs\/remotes\/[^/]+\/|origin\/)/, "") ?? null;
    // Ask the authenticated destination which commits it already has. If it
    // cannot be asked, nothing is pushed (fail closed).
    let listed: string;
    try {
      const patterns = ["HEAD", issueRef, ...(baseBranch ? [`refs/heads/${baseBranch}`] : [])];
      listed = await git(["ls-remote", "--", input.repoUrl, ...patterns], { env: remoteEnv, configArgs });
    } catch (error) {
      // Transient (network, auth): reported like a failed push so it is retried.
      return result(committed ? "committed_push_failed" : "push_failed",
        { committed, headSha, detail: `cannot list destination refs: ${errorDetail(error)}` });
    }
    const remoteTips = new Map<string, string>();
    for (const line of listed.split("\n")) {
      const [sha, ref] = line.trim().split(/\s+/);
      if (sha && ref && /^[0-9a-f]{40,64}$/.test(sha)) remoteTips.set(ref, sha);
    }
    // Only tips this clone has as commits can bound the outgoing range. Fetch
    // listed tips it lacks (typically a base branch that moved since the
    // worktree was created) so the guard does not see all history as outgoing.
    // A tip that still cannot be fetched just means more history is inspected.
    const hasCommit = (sha: string) => git(["cat-file", "-e", `${sha}^{commit}`]).then(() => true, () => false);
    const missingRefs = [...remoteTips].filter(([ref]) => ref.startsWith("refs/heads/"));
    const toFetch: string[] = [];
    for (const [ref, sha] of missingRefs) if (!await hasCommit(sha)) toFetch.push(ref);
    if (toFetch.length > 0) {
      await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--", input.repoUrl, ...toFetch],
        { env: remoteEnv, configArgs }).catch(() => undefined);
    }
    const publishedTips: string[] = [];
    for (const sha of new Set(remoteTips.values())) {
      if (await hasCommit(sha)) publishedTips.push(sha);
    }
    const issueTip = remoteTips.get(issueRef);
    const onIssueBranch = Boolean(issueTip) && (issueTip === headSha || (publishedTips.includes(issueTip!)
      // The remote branch may already contain HEAD (someone pushed on top).
      && await git(["merge-base", "--is-ancestor", headSha, issueTip!]).then(() => true, () => false)));
    if (onIssueBranch) {
      if (!committed) return result("already_on_remote", { headSha, remoteRef: issueRef });
    } else {
      const refused = await inspectOutgoingHistory(git, publishedTips);
      if (refused) return { ...refused, committed, headSha };
    }

    const push = (ref: string) => git(["push", "--porcelain", "--", input.repoUrl, `HEAD:${ref}`], { env: remoteEnv, configArgs });
    const pushToIssueBranch = Boolean(input.branchName) && input.branchName !== baseBranch
      && !/^(main|master|develop|trunk)$/.test(input.branchName);
    if (pushToIssueBranch) {
      try {
        await push(issueRef);
        return result("pushed", { committed, headSha, remoteRef: issueRef });
      } catch {
        // Fall through to a dedicated WIP branch (for example a non-fast-forward).
      }
    }
    const wipRef = `refs/heads/${wipBranchName(input.issueIdentifier, headSha)}`;
    try {
      await push(wipRef);
      return result("pushed_wip_branch", { committed, headSha, remoteRef: wipRef });
    } catch (error) {
      return result(committed ? "committed_push_failed" : "push_failed", { committed, headSha, detail: errorDetail(error) });
    }
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return result("failed", { detail: errorDetail(error) });
  }
}

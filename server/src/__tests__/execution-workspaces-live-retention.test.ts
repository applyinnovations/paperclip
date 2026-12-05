import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  applyPendingMigrations,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  executionWorkspaces,
  issueWorkProducts,
  issues,
  projects,
} from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { executionWorkspaceService } from "../services/execution-workspaces.ts";

// The terminal-workspace reaper with `currentRetentionSettings`, as the server
// builds it when the retention keys can change at runtime
// (PAPERCLIP_RELOADABLE_ENV_DIR).

const execFileAsync = promisify(execFile);
const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_EXECUTION_WORKSPACES_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres live retention tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW_MS = Date.UTC(2026, 5, 1);

async function git(cwd: string, args: string[]) {
  const output = await execFileAsync("git", ["-C", cwd, ...args], { cwd });
  return output.stdout.trim();
}

describeEmbeddedPostgres("executionWorkspaceService with live retention settings", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempDirs = new Set<string>();
  const pullRequests = new Map<string, { state: "merged"; headRef: string; headSha: string }>();

  beforeAll(async () => {
    if (externalUrl) await applyPendingMigrations(externalUrl);
    else tempDb = await startEmbeddedPostgresTestDatabase("paperclip-execution-workspaces-live-retention-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueWorkProducts);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
    pullRequests.clear();
    for (const dir of tempDirs) await fs.rm(dir, { recursive: true, force: true });
    tempDirs.clear();
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  /** A workspace whose issue was done a day ago and whose PR merged. */
  async function seedDeliveredWorkspace() {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `L${companyId.slice(0, 8).toUpperCase()}`;
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-live-retention-"));
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-live-retention-${randomUUID()}`);
    tempDirs.add(repoRoot);
    tempDirs.add(worktreePath);
    await git(repoRoot, ["init"]);
    await git(repoRoot, ["config", "user.name", "Paperclip Test"]);
    await git(repoRoot, ["config", "user.email", "test@paperclip.local"]);
    await fs.writeFile(path.join(repoRoot, "README.md"), "# Test repo\n", "utf8");
    await git(repoRoot, ["add", "README.md"]);
    await git(repoRoot, ["commit", "-m", "Initial commit"]);
    await git(repoRoot, ["branch", "-M", "main"]);
    await git(repoRoot, ["branch", "delivery"]);
    await git(repoRoot, ["worktree", "add", worktreePath, "delivery"]);
    await fs.writeFile(path.join(worktreePath, "delivered.txt"), "delivered\n", "utf8");
    await git(worktreePath, ["add", "delivered.txt"]);
    await git(worktreePath, ["commit", "-m", "Delivered change"]);
    const headSha = await git(worktreePath, ["rev-parse", "HEAD"]);

    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix, requireBoardApprovalForNewAgents: false });
    await db.insert(projects).values({ id: projectId, companyId, name: "Live retention", status: "in_progress" });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: `${issuePrefix}-1`,
      status: "active",
      cwd: worktreePath,
      providerRef: worktreePath,
      providerType: "git_worktree",
      repoUrl: "https://github.com/paperclipai/paperclip.git",
      baseRef: "main",
      branchName: "delivery",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      identifier: `${issuePrefix}-1`,
      title: "Delivered source issue",
      status: "done",
      priority: "medium",
      executionWorkspaceId,
      completedAt: new Date(NOW_MS - DAY_MS),
    });
    await db.update(executionWorkspaces)
      .set({ sourceIssueId: issueId, updatedAt: new Date(NOW_MS - DAY_MS) })
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    await db.insert(issueWorkProducts).values({
      companyId,
      issueId,
      executionWorkspaceId,
      type: "pull_request",
      provider: "github",
      title: "Delivered PR",
      url: "https://github.com/paperclipai/paperclip/pull/10623",
      status: "merged",
    });
    pullRequests.set(`${companyId}:10623`, { state: "merged", headRef: "delivery", headSha });
    return { executionWorkspaceId };
  }

  async function statusOf(executionWorkspaceId: string) {
    const [row] = await db.select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    return row?.status ?? null;
  }

  it("takes a changed cooldown on the next sweep, without a new service", async () => {
    const seeded = await seedDeliveredWorkspace();
    let cooldownDays = 7;
    const service = executionWorkspaceService(db, {
      resolvePullRequestDetails: async (companyId, reference) =>
        pullRequests.get(`${companyId}:${reference.number}`) ?? { state: "unknown" as const, headRef: null, headSha: null },
      now: () => new Date(NOW_MS),
      // Long enough that only the settings change can explain a second look.
      terminalWorkspaceInspectionBackoffMs: 300_000,
      currentRetentionSettings: () => ({ workspaceReaperCooldownDays: cooldownDays }),
    });

    expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, skippedCooldown: 1 });
    expect(await statusOf(seeded.executionWorkspaceId)).toBe("active");

    cooldownDays = 0;
    expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 1, skippedCooldown: 0 });
    expect(await statusOf(seeded.executionWorkspaceId)).toBe("archived");
  }, 40_000);
});

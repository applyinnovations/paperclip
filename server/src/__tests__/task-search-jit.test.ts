// APP-2968: task search runs with PostgreSQL JIT off (services/task-search-jit.ts).
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyPendingMigrations, companies, companyMemberships, createDb, issues, projects, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "@paperclipai/db";
import { companySearchQuerySchema } from "@paperclipai/shared";
import { issueReadSqlCondition } from "../services/authorization.js";
import { companySearchService } from "../services/company-search.js";
import { issueService } from "../services/issues.js";
import { parseTaskSearch, taskSearchCtes, taskSearchScore } from "../services/task-search.js";
import { runTaskSearchStatement } from "../services/task-search-jit.js";
import { recursiveIssueWork } from "./helpers/privacy-query-fixture.js";

const support = await getEmbeddedPostgresTestSupport();
// Embedded PostgreSQL has no LLVM JIT. SEARCH_EVAL_DATABASE_URL points these
// tests at a server that has it (as production's CloudNativePG image does).
const externalUrl = process.env.SEARCH_EVAL_DATABASE_URL;

describe.skipIf(!support.supported && !externalUrl)("task search with PostgreSQL JIT off", () => {
  let tempDb: { connectionString: string; cleanup: () => Promise<void> };
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  // Unique per run, so the opt-in tests can rerun against a persistent SEARCH_EVAL_DATABASE_URL.
  const prefix = `J${companyId.slice(0, 6).toUpperCase()}`;
  let readCondition: Awaited<ReturnType<typeof issueReadSqlCondition>>;

  const agentReadCondition = () => issueReadSqlCondition(db, {
    type: "agent", agentId: randomUUID(), companyId, authorizingUserId: "search-owner", onBehalfOfUserId: "search-owner", source: "agent_jwt",
  });

  // Records the `jit` setting each db.transaction ran under.
  async function transactionJitSettings(run: () => Promise<unknown>) {
    const transaction = db.transaction.bind(db);
    const settings: string[] = [];
    const spy = vi.spyOn(db, "transaction").mockImplementation(((body: Parameters<typeof db.transaction>[0], ...rest: unknown[]) =>
      transaction(async (tx) => {
        const result = await body(tx);
        const [row] = await tx.execute(sql`SELECT current_setting('jit') AS jit`);
        settings.push(String(row!.jit));
        return result;
      }, ...(rest as []))) as typeof db.transaction);
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
    return settings;
  }

  beforeAll(async () => {
    if (externalUrl) await applyPendingMigrations(externalUrl);
    tempDb = externalUrl
      ? { connectionString: externalUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("paperclip-search-jit-");
    // The pool now defaults to JIT off. Start on to prove SET LOCAL is scoped.
    db = createDb(tempDb.connectionString, { jit: true });
    await db.insert(companies).values({ id: companyId, name: "Search JIT", issuePrefix: prefix });
    await db.insert(issues).values([
      { companyId, title: "Sandbox callback bridge times out", identifier: `${prefix}-1` },
      { companyId, title: "Bridge retries after a 409", identifier: `${prefix}-2` },
    ]);
    readCondition = await agentReadCondition();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("runs issue list search and company search with JIT off, for that transaction only", async () => {
    const settings = await transactionJitSettings(async () => {
      await issueService(db).list(companyId, { q: "callback bridge", limit: 20, readCondition });
      await companySearchService(db).search(companyId, companySearchQuerySchema.parse({ q: "callback bridge" }), { issueReadCondition: readCondition });
    });
    expect(settings).toEqual(["off", "off"]);
    const [session] = await db.execute(sql`SELECT current_setting('jit') AS jit`);
    expect(session!.jit).toBe("on");
  });

  it("still finds matches, and leaves a list without q outside a transaction", async () => {
    const found = await issueService(db).list(companyId, { q: "callback bridge", limit: 20 });
    expect(found.map((row) => row.identifier)).toContain(`${prefix}-1`);
    expect(await transactionJitSettings(() => issueService(db).list(companyId, { limit: 20 }))).toEqual([]);
  });

  it("runs the builder on db directly when search is false", async () => {
    const executors: unknown[] = [];
    await runTaskSearchStatement(db, false, async (executor) => { executors.push(executor); });
    expect(executors).toEqual([db]);
  });

  it("bypasses recursive privacy walks during agent free-text search over open child issues while keeping private children hidden", async () => {
    const childCompanyId = randomUUID();
    const childPrefix = `C${childCompanyId.slice(0, 6).toUpperCase()}`;
    const ownerUserId = `owner-${randomUUID()}`;
    await db.insert(companies).values({ id: childCompanyId, name: "Search Child Privacy", issuePrefix: childPrefix });
    await db.insert(companyMemberships).values({
      companyId: childCompanyId,
      principalType: "user",
      principalId: ownerUserId,
      status: "active",
      membershipRole: "operator",
    });
    const [openProject] = await db.insert(projects).values({
      companyId: childCompanyId,
      name: "Open search project",
      visibility: "open",
    }).returning();
    const [openRoot] = await db.insert(issues).values({
      companyId: childCompanyId,
      projectId: openProject!.id,
      title: "Root tracking issue",
      identifier: `${childPrefix}-1`,
      visibility: "open",
      createdByUserId: "other-user",
    }).returning();
    const [privateRoot] = await db.insert(issues).values({
      companyId: childCompanyId,
      projectId: openProject!.id,
      title: "Private callback bridge root",
      identifier: `${childPrefix}-2`,
      visibility: "private",
      createdByUserId: "other-user",
    }).returning();
    const childRows = Array.from({ length: 120 }, (_, i) => ({
      companyId: childCompanyId,
      projectId: openProject!.id,
      parentId: openRoot!.id,
      privacyParentIssueId: openRoot!.id,
      title: i % 4 === 0 ? `Sandbox callback bridge worker ${i}` : `Bridge queue task ${i}`,
      identifier: `${childPrefix}-${i + 10}`,
      visibility: "open" as const,
      createdByUserId: "other-user",
    }));
    await db.insert(issues).values([
      ...childRows,
      {
        companyId: childCompanyId,
        projectId: openProject!.id,
        parentId: privateRoot!.id,
        privacyParentIssueId: privateRoot!.id,
        title: "Callback bridge secret child",
        identifier: `${childPrefix}-999`,
        visibility: "open",
        createdByUserId: "other-user",
      },
    ]);
    await db.execute(sql`ANALYZE issues`);

    const childReadCondition = await issueReadSqlCondition(db, {
      type: "agent",
      agentId: randomUUID(),
      companyId: childCompanyId,
      onBehalfOfUserId: ownerUserId,
      source: "agent_jwt",
    });

    const captured: Array<{ query: string; parameters: unknown[] }> = [];
    const prevDebug = db.$client.options.debug;
    db.$client.options.debug = (_conn, query, parameters) => {
      captured.push({ query, parameters: [...parameters] });
    };
    let results: Awaited<ReturnType<ReturnType<typeof issueService>["list"]>>;
    try {
      results = await issueService(db).list(childCompanyId, {
        q: "callback bridge",
        limit: 5,
        readCondition: childReadCondition,
      });
    } finally {
      db.$client.options.debug = prevDebug;
    }

    expect(results).toHaveLength(5);
    expect(results.map((r) => r.identifier)).not.toContain(`${childPrefix}-2`);
    expect(results.map((r) => r.identifier)).not.toContain(`${childPrefix}-999`);

    const candidateStmt = captured.find((s) => /WITH\s+scored\s+AS\s+MATERIALIZED/i.test(s.query));
    expect(candidateStmt).toBeDefined();
    const [explain] = await db.$client.unsafe(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${candidateStmt!.query}`,
      candidateStmt!.parameters as never[],
    );
    const work = recursiveIssueWork(explain!["QUERY PLAN"][0].Plan);
    // Only the 2 restricted rows (privateRoot and its child) may enter the recursive walk;
    // the 120 open child matches must bypass it completely.
    expect(work.inspectedRows).toBeLessThanOrEqual(8);
  });

  it.runIf(process.env.SEARCH_EVAL_SCALE === "1")("keeps agent search p95 under 2 s at 10k tasks / 30k comments", async () => {
    await db.execute(sql`
      INSERT INTO issues (company_id, title, description, identifier)
      SELECT ${companyId}, 'Routine deployment checkpoint ' || n,
        repeat('Review the build output and update the deployment checklist. ', 5), ${prefix} || '-S' || n
      FROM generate_series(1, 10000) n
    `);
    await db.execute(sql`
      INSERT INTO issue_comments (company_id, issue_id, body)
      SELECT ${companyId}, id, repeat('Routine progress report: verified the output and recorded the findings. ', 5)
      FROM issues CROSS JOIN generate_series(1, 3) n
      WHERE company_id = ${companyId} AND identifier LIKE ${`${prefix}-S%`}
    `);
    await db.execute(sql`ANALYZE issues`);
    await db.execute(sql`ANALYZE issue_comments`);

    // Reproduction: where the server has JIT, the agent-reader search statement
    // is planned for JIT by default, and not inside runTaskSearchStatement.
    const [{ available }] = await db.execute(sql`SELECT pg_jit_available() AS available`) as unknown as Array<{ available: boolean }>;
    const search = parseTaskSearch("callback bridge");
    const statement = sql`EXPLAIN (FORMAT TEXT)
      ${taskSearchCtes(companyId, search, true, undefined, readCondition)}
      SELECT m.id, ${taskSearchScore(search)} AS score FROM matched m`;
    const planText = (rows: unknown) => (rows as Array<Record<string, string>>).map((row) => Object.values(row)[0]).join("\n");
    const withJitOff = planText(await runTaskSearchStatement(db, true, (tx) => tx.execute(statement)));
    expect(withJitOff).not.toMatch(/^JIT:/m);
    if (available) expect(planText(await db.execute(statement))).toMatch(/^JIT:/m);

    const latency: Array<{ engine: string; q: string; p95Ms: number }> = [];
    for (const engine of ["list", "company"] as const) {
      for (const q of ["bridge", "callback bridge", "zzqxv", "routine", "mibile api"]) {
        const durations: number[] = [];
        for (let i = 0; i < 21; i++) {
          const start = performance.now();
          if (engine === "list") await issueService(db).list(companyId, { q, limit: 20, readCondition });
          else await companySearchService(db).search(companyId, companySearchQuerySchema.parse({ q }), { issueReadCondition: readCondition });
          durations.push(performance.now() - start);
        }
        latency.push({ engine, q, p95Ms: durations.slice(1).sort((a, b) => a - b)[18]! });
      }
    }
    console.log("AGENT SEARCH LATENCY", JSON.stringify({ jitAvailable: available, latency }));
    // Agents search through the sandbox bridge, whose budget is 10 s end to end.
    for (const row of latency) expect(row.p95Ms, `${row.engine} ${row.q}`).toBeLessThan(2_000);
  }, 300_000);
});

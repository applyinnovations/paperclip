import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyPendingMigrations, createDb } from "@paperclipai/db";
import { __clearIssueListResponseCacheForTests, issueRoutes } from "../routes/issues.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { routeApp } from "./helpers/route-test-harness.js";

/**
 * Regression check for the three issue routes that agents call through the
 * 10 s sandbox bridge: the default company issue page, free-text `q=` search
 * and `GET /api/issues/:id`. The fixture has the size of the production
 * company where they timed out (3,400 issues, 17k comments, ~140k activity
 * rows, runs, recovery actions, relations and documents).
 *
 * Each route must answer inside a wall-clock budget and inside a shared-buffer
 * budget for its SQL (the buffer count is stable across hosts, so it catches a
 * plan that starts to scan a growing table even on a fast CI runner). No
 * statement may be eligible for JIT: CI Postgres has no LLVM, so the check is
 * that the session has `jit=off` or the statement costs less than
 * `jit_above_cost`, which is what decides JIT on an LLVM build such as the
 * CloudNativePG image.
 *
 * JIT-enabled path: point PAPERCLIP_ISSUE_ROUTE_COST_TEST_DATABASE_URL at a
 * PostgreSQL built with LLVM (for example nixpkgs `postgresql_18_jit`) and set
 * DATABASE_JIT=true. The JIT guard and the latency budgets then fail, which is
 * the regression this test exists to catch. Commands and results are in
 * docs/performance/issue-routes-large-fixture.md.
 */
const external = resolveExternalTestDatabaseUrl("PAPERCLIP_ISSUE_ROUTE_COST_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

const ISSUES = 3_400;
const COMMENTS_PER_ISSUE = 5;
const ACTIVITY_PER_ISSUE = 40;
const RUNS_PER_ISSUE = 4;
const RECOVERY_ACTIONS_PER_ISSUE = 5;
const DOCUMENTS = 2_600;
// Timed calls per route (best one is checked); raise it to record a distribution.
const SAMPLES = Math.max(3, Number(process.env.ISSUE_ROUTE_COST_SAMPLES) || 3);

// Budgets: the bridge times out at 10 s. Wall-clock budgets leave room for a
// slow, shared CI runner; buffer budgets are about 3x the measured value. The
// SQL budget is the summed EXPLAIN ANALYZE execution time of the route's
// statements: it holds the default page to its "well under 1 s" target without
// counting Node and supertest overhead (measured 140-200 ms on PostgreSQL 18.7
// with jit=off; see docs/performance/issue-routes-large-fixture.md).
const ROUTES = [
  { name: "default page", path: (c: string) => `/api/companies/${c}/issues`, maxMs: 3_000, maxSqlMs: 750, maxBuffers: 200_000 },
  { name: "q=queue", path: (c: string) => `/api/companies/${c}/issues?q=queue&limit=5`, maxMs: 3_000, maxSqlMs: 2_000, maxBuffers: 320_000 },
  { name: "issue detail", path: (_c: string, id: string) => `/api/issues/${id}`, maxMs: 1_500, maxSqlMs: 250, maxBuffers: 1_000 },
] as const;

type Plan = { "Total Cost": number; "Shared Hit Blocks"?: number; "Shared Read Blocks"?: number };
type Explain = { Plan: Plan; JIT?: unknown; "Execution Time"?: number };

describe.skipIf(!support.supported)("issue routes on a production-sized company", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let detailIssueId: string;
  let agentActor: Record<string, unknown>;
  let boardActor: Record<string, unknown>;
  let capture = false;
  const statements: Array<{ query: string; parameters: unknown[] }> = [];

  beforeAll(async () => {
    if (external) await applyPendingMigrations(external);
    else temporary = await startEmbeddedPostgresTestDatabase("issue-route-cost-");
    // createDb reads DATABASE_JIT like the server does, so the JIT-enabled path
    // exercises the same option.
    const jit = process.env.DATABASE_JIT === "true" ? true : undefined;
    db = createDb(external ?? temporary!.connectionString, { maxConnections: 6, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0, ...(jit ? { jit } : {}) });
    db.$client.options.onnotice = () => {};
    db.$client.options.debug = (_connection, query, parameters) => {
      if (capture) statements.push({ query, parameters: [...parameters] });
    };
    const raw = (query: string, parameters: unknown[] = []) => db.$client.unsafe(query, parameters as never[]);
    if (external) await raw(`truncate companies cascade`);

    const [company] = await raw(`insert into companies (name, issue_prefix) values ('Large fixture', 'APP') returning id`);
    companyId = company!.id as string;
    const [project] = await raw(`insert into projects (company_id, name, status, visibility) values ($1, 'Main', 'in_progress', 'open') returning id`, [companyId]);
    const projectId = project!.id as string;
    await raw(`insert into agents (company_id, name, status, adapter_type)
      select $1, 'agent-' || g, 'active', 'process' from generate_series(1, 10) g`, [companyId]);
    const words = "alpha beta gamma delta queue backlog deploy runner sandbox review merge release budget heartbeat issue "
      + "comment index scan cache memory pod eviction tmp volume plugin worker agent board approval secret token";
    // Deterministic pseudo-random text so plans and buffer counts repeat.
    await raw(`create or replace function pg_temp.words(seed int, n int) returns text language sql immutable as $$
      select string_agg((string_to_array('${words}', ' '))[1 + ((seed * 7919 + g * 104729) % 30)], ' ')
      from generate_series(1, n) g $$`);
    await raw(`insert into issues (company_id, project_id, title, description, status, priority, identifier, issue_number,
        assignee_agent_id, created_at, updated_at)
      select $1, $3, pg_temp.words(g, 6), pg_temp.words(g, 300),
        (array['done','done','done','done','cancelled','todo','in_progress','blocked','in_review','backlog'])[1 + (g % 10)],
        (array['low','medium','high','critical'])[1 + (g % 4)], 'APP-' || g, g,
        (select id from agents where company_id = $1 order by name offset (g % 10) limit 1),
        now() - (g || ' minutes')::interval, now() - (g || ' minutes')::interval
      from generate_series(1, $2::int) g`, [companyId, ISSUES, projectId]);
    await raw(`update issues set parent_id = p.id, privacy_parent_issue_id = p.id from issues p
      where issues.company_id = $1 and p.company_id = $1 and issues.issue_number > 50 and issues.issue_number % 10 <> 0
        and p.issue_number = 1 + (issues.issue_number * 7) % (issues.issue_number - 1)`, [companyId]);
    await raw(`insert into issue_comments (company_id, issue_id, body, created_at)
      select i.company_id, i.id, pg_temp.words(i.issue_number + c, 400), i.created_at + (c || ' seconds')::interval
      from issues i, generate_series(1, $1::int) c where i.company_id = $2`, [COMMENTS_PER_ISSUE, companyId]);
    await raw(`insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
      select i.company_id, 'agent', 'x', (array['issue.updated','issue.comment_added','heartbeat.invoked','issue.read_marked'])[1 + (a % 4)],
        'issue', i.id::text, jsonb_build_object('status', 'done', 'blob', repeat('x', 500)), i.created_at + (a || ' seconds')::interval
      from issues i, generate_series(1, $1::int) a where i.company_id = $2`, [ACTIVITY_PER_ISSUE, companyId]);
    await raw(`insert into heartbeat_runs (company_id, agent_id, issue_id, status, context_snapshot, created_at)
      select i.company_id, i.assignee_agent_id, i.id,
        case when r = 1 and i.status = 'in_progress' then 'running' else 'succeeded' end,
        jsonb_build_object('issueId', i.id::text, 'blob', pg_temp.words(i.issue_number + r, 300)),
        i.created_at + (r || ' minutes')::interval
      from issues i, generate_series(1, $1::int) r where i.company_id = $2`, [RUNS_PER_ISSUE, companyId]);
    await raw(`insert into issue_recovery_actions (company_id, source_issue_id, kind, cause, fingerprint, next_action, status)
      select i.company_id, i.id, 'stranded', 'c', md5(i.id::text || r), 'n',
        case when r = 1 and i.issue_number % 7 = 0 then 'active' else 'resolved' end
      from issues i, generate_series(1, $1::int) r where i.company_id = $2`, [RECOVERY_ACTIONS_PER_ISSUE, companyId]);
    await raw(`insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
      select i.company_id, 'system', 'x', 'issue.recovery_action_resolved', 'issue', i.id::text,
        jsonb_build_object('source', 'source_revalidation', 'trigger', 'read_projection', 'blob', repeat('y', 800)),
        now() - (a || ' seconds')::interval
      from issues i, generate_series(1, 20) a where i.company_id = $1 and i.issue_number % 7 = 0`, [companyId]);
    await raw(`insert into issue_relations (company_id, issue_id, related_issue_id, type)
      select company_id, parent_id, id, 'blocks' from issues
      where company_id = $1 and parent_id is not null and issue_number % 2 = 0`, [companyId]);
    await raw(`insert into documents (company_id, title, latest_body)
      select $1, pg_temp.words(g, 5), pg_temp.words(g, 800) from generate_series(1, $2::int) g`, [companyId, DOCUMENTS]);
    await raw(`insert into issue_documents (company_id, issue_id, document_id, key)
      select d.company_id, i.id, d.id, 'plan'
      from (select id, company_id, row_number() over (order by id) rn from documents where company_id = $1) d
      join issues i on i.company_id = $1 and i.issue_number = 1 + d.rn % $2::int`, [companyId, ISSUES]);
    await raw(`analyze`);

    const userId = "user-large-fixture";
    await raw(`insert into company_memberships (company_id, principal_type, principal_id, status, membership_role)
      values ($1, 'user', $2, 'active', 'owner')`, [companyId, userId]);
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: userId, membershipRole: "owner", grantedByUserId: null });
    const [run] = await raw(`select id, agent_id from heartbeat_runs where company_id = $1 and status = 'running' limit 1`, [companyId]);
    const [detail] = await raw(`select id from issues where company_id = $1 and status = 'in_progress' and parent_id is not null
      order by issue_number limit 1`, [companyId]);
    detailIssueId = detail!.id as string;
    boardActor = { type: "board", source: "session", userId, companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }], isInstanceAdmin: false };
    agentActor = { type: "agent", source: "agent_jwt", agentId: run!.agent_id, companyId, runId: run!.id,
      onBehalfOfUserId: userId, companyIds: [companyId],
      onBehalfOfMemberships: [{ companyId, membershipRole: "owner", status: "active" }] };
  }, 300_000);

  afterAll(async () => {
    if (external) await db?.$client.unsafe(`truncate companies cascade`).catch(() => {});
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  it("keeps the database session out of JIT", async () => {
    const [setting] = await db.$client`select current_setting('jit') as jit`;
    if (process.env.DATABASE_JIT !== "true") expect(setting?.jit).toBe("off");
  });

  const cases = (["agent", "board"] as const).flatMap(actor => ROUTES.map(route => ({ actor, ...route })));
  it.each(cases)("$actor $name stays inside its budget", async ({ actor, path, maxMs, maxSqlMs, maxBuffers }) => {
    const app = routeApp(db, (actor === "agent" ? agentActor : boardActor) as never, issueRoutes as never);
    const url = path(companyId, detailIssueId);
    // Warm the connection pool and the catalog caches, then time the best of
    // SAMPLES cold-cache (no response cache) calls.
    __clearIssueListResponseCacheForTests();
    expect((await request(app).get(url)).status).toBe(200);
    const timings: number[] = [];
    let body: unknown;
    for (let attempt = 0; attempt < SAMPLES; attempt += 1) {
      __clearIssueListResponseCacheForTests();
      statements.length = 0;
      capture = true;
      const started = performance.now();
      const response = await request(app).get(url);
      timings.push(performance.now() - started);
      capture = false;
      expect(response.status, response.text.slice(0, 300)).toBe(200);
      body = response.body;
    }
    if (Array.isArray(body)) expect(body.length).toBeGreaterThan(0);

    const [{ jit, jit_above_cost: jitAboveCost }] = await db.$client`
      select current_setting('jit') as jit, current_setting('jit_above_cost')::float8 as jit_above_cost`;
    let buffers = 0;
    let sqlMs = 0;
    let maxCost = 0;
    const jitEligible: string[] = [];
    const jitCompiled: string[] = [];
    for (const statement of statements) {
      if (!/^\s*(select|with)\b/i.test(statement.query)) continue;
      const [row] = await db.$client.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement.query}`,
        statement.parameters as never[]);
      const explain = (row!["QUERY PLAN"] as Explain[])[0]!;
      // The root node's buffer counts include its children.
      buffers += (explain.Plan["Shared Hit Blocks"] ?? 0) + (explain.Plan["Shared Read Blocks"] ?? 0);
      sqlMs += explain["Execution Time"] ?? 0;
      maxCost = Math.max(maxCost, explain.Plan["Total Cost"]);
      const summary = statement.query.replace(/\s+/g, " ").slice(0, 160);
      if (jit === "on" && explain.Plan["Total Cost"] > Number(jitAboveCost)) jitEligible.push(summary);
      if (explain.JIT) jitCompiled.push(summary);
      // ISSUE_ROUTE_COST_PROFILE=1 prints each statement's cost; =plans also prints its text plan.
      if (process.env.ISSUE_ROUTE_COST_PROFILE) {
        process.stdout.write(JSON.stringify({ statementCost: { ms: explain["Execution Time"], cost: Math.round(explain.Plan["Total Cost"]),
          buffers: (explain.Plan["Shared Hit Blocks"] ?? 0) + (explain.Plan["Shared Read Blocks"] ?? 0), summary } }) + "\n");
        if (process.env.ISSUE_ROUTE_COST_PROFILE === "plans") {
          const plan = await db.$client.unsafe(`EXPLAIN (ANALYZE, BUFFERS) ${statement.query}`, statement.parameters as never[]);
          process.stdout.write(plan.map((line) => line["QUERY PLAN"]).join("\n") + "\n---\n");
        }
      }
    }
    const best = Math.min(...timings);
    process.stdout.write(JSON.stringify({ issueRouteCost: { actor, url: url.replace(companyId, ":companyId").replace(detailIssueId, ":id"),
      timingsMs: timings.map(Math.round), statements: statements.length, sqlMs: Math.round(sqlMs), sharedBuffers: buffers, maxStatementCost: Math.round(maxCost),
      jit, jitEligible: jitEligible.length, jitCompiled: jitCompiled.length } }) + "\n");

    expect(jitEligible, "statements PostgreSQL with LLVM would JIT-compile on every call").toEqual([]);
    expect(jitCompiled).toEqual([]);
    expect(buffers).toBeLessThanOrEqual(maxBuffers);
    expect(sqlMs, "summed EXPLAIN ANALYZE execution time of the route's statements").toBeLessThanOrEqual(maxSqlMs);
    expect(best).toBeLessThanOrEqual(maxMs);
  }, 120_000);
});

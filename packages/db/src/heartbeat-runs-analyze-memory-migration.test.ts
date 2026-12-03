import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const d = support.supported ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

// ANALYZE keeps the value of every extended-statistics expression it evaluates
// until it finishes, including the detoasted column the expression read. On
// heartbeat_runs that is the whole decompressed result_json of every sampled
// row: gigabytes in production, which OOM-killed Postgres (APP-2560). Index
// expressions are evaluated per row and freed, so they are not affected.
d("heartbeat_runs ANALYZE memory migration", () => {
  it("leaves no extended statistics over heartbeat_runs and is idempotent", async () => {
    const dbh = await startEmbeddedPostgresTestDatabase("app2560-extstats-");
    cleanups.push(() => dbh.cleanup());
    const sql = postgres(dbh.connectionString, { max: 1, onnotice: () => {} });
    cleanups.push(async () => { await sql.end(); });

    const listStats = () => sql`
      SELECT s.stxname FROM pg_statistic_ext s
      WHERE s.stxrelid = 'public.heartbeat_runs'::regclass`;
    expect(await listStats()).toEqual([]);

    const migration = await readFile(
      fileURLToPath(new URL("./migrations/0452_drop_heartbeat_runs_result_json_ext_stats.sql", import.meta.url)),
      "utf8",
    );
    await sql.unsafe(migration);
    expect(await listStats()).toEqual([]);

    // A database migrated before 0452 still has the object; 0452 removes it.
    await sql.unsafe(`CREATE STATISTICS "heartbeat_runs_native_response_selection_stats"
      ON (jsonb_typeof("result_json" #> '{presentationDecision,commentId}')) FROM "heartbeat_runs"`);
    expect(await listStats()).toHaveLength(1);
    await sql.unsafe(migration);
    expect(await listStats()).toEqual([]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});

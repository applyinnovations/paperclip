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
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

describeEmbeddedPostgres("0514 heartbeat_runs result_json statistics migration", () => {
  it("leaves no extended statistics on heartbeat_runs and drops an existing object idempotently", async () => {
    const dbh = await startEmbeddedPostgresTestDatabase("heartbeat-runs-ext-stats-");
    cleanups.push(() => dbh.cleanup());
    const sql = postgres(dbh.connectionString, { max: 1, onnotice: () => {} });
    cleanups.push(async () => {
      await sql.end();
    });

    const listStats = async () =>
      (await sql<{ stxname: string }[]>`
        SELECT stxname FROM pg_statistic_ext
        WHERE stxrelid = 'public.heartbeat_runs'::regclass`).map((row) => row.stxname);

    expect(await listStats()).toEqual([]);

    const migration = await readFile(
      fileURLToPath(new URL("./migrations/0514_drop_heartbeat_runs_result_json_stats.sql", import.meta.url)),
      "utf8",
    );

    await sql.unsafe(`CREATE STATISTICS "heartbeat_runs_native_response_selection_stats"
      ON (jsonb_typeof("result_json" #> '{presentationDecision,commentId}')) FROM "heartbeat_runs"`);
    expect(await listStats()).toEqual(["heartbeat_runs_native_response_selection_stats"]);

    await sql.unsafe(migration);
    expect(await listStats()).toEqual([]);

    await sql.unsafe(migration);
    expect(await listStats()).toEqual([]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});

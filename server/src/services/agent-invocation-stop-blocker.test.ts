import { PgDialect } from "drizzle-orm/pg-core";
import { environmentLeases, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import type { SQL } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { agentExecutionStopBlocker } from "./agent-execution-stop.js";
import { heartbeatService } from "./heartbeat.js";

const HEAVY_HEARTBEAT_RUN_COLUMNS = [
  "resultJson",
  "contextSnapshot",
  "stdoutExcerpt",
  "stderrExcerpt",
  "runnerProfileJson",
  "usageJson",
] as const;

interface RecordedSelect {
  fields: Record<string, unknown> | undefined;
  table: unknown;
  whereSql: string;
  whereParams: unknown[];
}

function createInspectableDb(options: {
  heartbeatRunRows?: Array<Record<string, unknown>>;
  leaseRows?: Array<Record<string, unknown>>;
  coordinatorRows?: Array<Record<string, unknown>>;
} = {}) {
  const dialect = new PgDialect();
  const selects: RecordedSelect[] = [];
  const heartbeatRunRows = options.heartbeatRunRows ?? [];
  const leaseRows = options.leaseRows ?? [];
  const coordinatorRows = options.coordinatorRows ?? [];

  const select = vi.fn((fields?: Record<string, unknown>) => {
    const entry: RecordedSelect = {
      fields,
      table: undefined,
      whereSql: "",
      whereParams: [],
    };
    selects.push(entry);

    const resolveRows = () => {
      if (entry.table === heartbeatRuns) return heartbeatRunRows;
      if (entry.table === environmentLeases) return leaseRows;
      if (entry.table === nativeRunFinalizations) return coordinatorRows;
      return [];
    };

    const builder: Record<string, unknown> = {
      from(table: unknown) {
        entry.table = table;
        return builder;
      },
      innerJoin() {
        return builder;
      },
      leftJoin() {
        return builder;
      },
      where(condition?: SQL) {
        if (condition) {
          const compiled = dialect.sqlToQuery(condition);
          entry.whereSql = compiled.sql;
          entry.whereParams = compiled.params;
        }
        return builder;
      },
      orderBy() {
        return builder;
      },
      limit() {
        return builder;
      },
      for() {
        return builder;
      },
      then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
        return Promise.resolve(resolveRows()).then(onFulfilled, onRejected);
      },
    };
    return builder;
  });

  const noopWrite = () => {
    const builder: Record<string, unknown> = {
      set: () => builder,
      values: () => builder,
      where: () => builder,
      returning: () => builder,
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve([]).then(onFulfilled, onRejected),
    };
    return builder;
  };

  const db = {
    select,
    update: vi.fn(noopWrite),
    insert: vi.fn(noopWrite),
    delete: vi.fn(noopWrite),
    transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
    execute: vi.fn(async () => ({ rows: [] })),
  } as unknown as Db;

  return { db, selects };
}

describe("stop-blocker heartbeat_runs query projection and filtering (APP-6364)", () => {
  it("agentInvocationStopBlocker projects only scalar columns and filters terminal runs in SQL", async () => {
    const { db, selects } = createInspectableDb();
    const svc = heartbeatService(db);

    const blocker = await svc.agentInvocationStopBlocker(["agent-1"], "pause");
    expect(blocker).toBeNull();

    const runSelects = selects.filter((s) => s.table === heartbeatRuns);
    expect(runSelects.length).toBeGreaterThan(0);

    for (const s of runSelects) {
      // Must always use an explicit column projection, never SELECT *
      expect(s.fields).toBeDefined();
      const projectedKeys = Object.keys(s.fields!);
      for (const heavyCol of HEAVY_HEARTBEAT_RUN_COLUMNS) {
        expect(projectedKeys).not.toContain(heavyCol);
      }
    }

    // The stop-blocker's own heartbeat_runs query must project only the 5 scalar fields
    // and filter out terminal statuses in SQL.
    const invocationStopQuery = runSelects.find(
      (s) =>
        s.fields &&
        "controllerLeaseExpiresAt" in s.fields &&
        "agentId" in s.fields &&
        "status" in s.fields,
    );
    expect(invocationStopQuery).toBeDefined();
    expect(Object.keys(invocationStopQuery!.fields!).sort()).toEqual([
      "agentId",
      "companyId",
      "controllerLeaseExpiresAt",
      "id",
      "status",
    ]);
    expect(invocationStopQuery!.whereSql.toLowerCase()).toContain("not in");
    expect(invocationStopQuery!.whereSql).toContain("controller_lease_expires_at");
    expect(invocationStopQuery!.whereParams).toEqual(
      expect.arrayContaining(["succeeded", "failed", "cancelled", "timed_out", "interrupted"]),
    );
  });

  it("agentInvocationStopBlocker reports run_not_terminal and run_controller_lease_held from projected rows", async () => {
    const runningCase = createInspectableDb({
      heartbeatRunRows: [
        {
          id: "run-running",
          companyId: "co-1",
          agentId: "agent-1",
          status: "running",
          controllerLeaseExpiresAt: null,
        },
      ],
    });
    expect(
      await heartbeatService(runningCase.db).agentInvocationStopBlocker(["agent-1"], "pause"),
    ).toBe("run_not_terminal");

    const leaseCase = createInspectableDb({
      heartbeatRunRows: [
        {
          id: "run-leased",
          companyId: "co-1",
          agentId: "agent-1",
          status: "cancelled",
          controllerLeaseExpiresAt: new Date(Date.now() + 60_000),
        },
      ],
    });
    expect(
      await heartbeatService(leaseCase.db).agentInvocationStopBlocker(["agent-1"], "pause"),
    ).toBe("run_controller_lease_held");
  });

  it("agentExecutionStopBlocker projects scalar columns and excludes heavy payload columns on agent sweep", async () => {
    const { db, selects } = createInspectableDb();

    const blocker = await agentExecutionStopBlocker(db, ["agent-1"]);
    expect(blocker).toBeNull();

    const runSelects = selects.filter((s) => s.table === heartbeatRuns);
    expect(runSelects.length).toBeGreaterThan(0);

    for (const s of runSelects) {
      expect(s.fields).toBeDefined();
      const projectedKeys = Object.keys(s.fields!);
      for (const heavyCol of HEAVY_HEARTBEAT_RUN_COLUMNS) {
        expect(projectedKeys).not.toContain(heavyCol);
      }
    }

    const sweepQuery = runSelects.find(
      (s) => s.fields && "processPid" in s.fields && "controllerLeaseExpiresAt" in s.fields,
    );
    expect(sweepQuery).toBeDefined();
    expect(sweepQuery!.whereSql.toLowerCase()).toContain("not in");
    expect(sweepQuery!.whereSql).toContain("controller_lease_expires_at");
    expect(sweepQuery!.whereSql).toContain("process_pid");
  });
});

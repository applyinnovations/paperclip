import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { and, eq, sql } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import {
  closeTestDatabase,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { serializeLogError } from "../middleware/error-serializer.js";
import { HTTP_LOG_REDACT_PATHS } from "../middleware/http-log-redaction.js";
import {
  LEGACY_RECOVERY_CAUSE,
  terminalizeLegacyExecution,
} from "../services/legacy-execution-recovery.js";

const externalTestDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL?.trim();
const support = externalTestDatabaseUrl
  ? { supported: true }
  : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)(
  "legacy execution recovery under insert lock contention and deadlocks",
  () => {
    let db: ReturnType<typeof createDb>;
    let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;

    beforeAll(async () => {
      if (externalTestDatabaseUrl) {
        db = createDb(externalTestDatabaseUrl);
      } else {
        temporary = await startEmbeddedPostgresTestDatabase("legacy-recovery-contention-");
        db = createDb(temporary.connectionString);
      }
    }, 60_000);

    afterAll(async () => {
      await closeTestDatabase(db, temporary);
    });

    async function seedFailedLegacyRun() {
      const companyId = randomUUID();
      const agentId = randomUUID();
      const issueId = randomUUID();
      const runId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        name: "Contention Co",
        issuePrefix: companyId.slice(0, 8),
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Engineer",
        role: "engineer",
        adapterType: "codex_local",
      });
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Stranded legacy execution",
        status: "in_progress",
        assigneeAgentId: agentId,
      });
      const [run] = await db
        .insert(heartbeatRuns)
        .values({
          id: runId,
          companyId,
          agentId,
          issueId,
          status: "failed",
          runtimeMode: "legacy",
          errorCode: "adapter_failed",
          finishedAt: new Date(),
          contextSnapshot: { issueId },
        })
        .returning();
      return { companyId, agentId, issueId, runId, run: run! };
    }

    it("retries and succeeds when agents FOR UPDATE triggers 55P03 lock_timeout on issue_recovery_actions insert", async () => {
      const f = await seedFailedLegacyRun();
      let agentLocked!: () => void;
      let releaseAgent!: () => void;
      const locked = new Promise<void>((resolve) => {
        agentLocked = resolve;
      });
      const released = new Promise<void>((resolve) => {
        releaseAgent = resolve;
      });

      const holder = db.transaction(async (tx) => {
        await tx
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.id, f.agentId))
          .for("update");
        agentLocked();
        await released;
      });
      await locked;

      const write = terminalizeLegacyExecution({
        db,
        run: f.run,
        status: f.run.status,
        fromStatuses: [f.run.status],
      });

      try {
        // Confirm the nested insert into issue_recovery_actions actually waited
        // on the agent FK KEY SHARE lock and let the first 1000ms lock_timeout
        // fire before releasing the holder.
        for (let waited = 0; ; waited += 25) {
          const blocked = await db.execute<{ pid: number }>(sql`
            select pid from pg_stat_activity
            where datname = current_database()
              and wait_event_type = 'Lock'
              and query like 'insert into "issue_recovery_actions"%'
          `);
          if (blocked.length > 0) break;
          if (waited > 10_000) throw new Error("insert into issue_recovery_actions never waited on the agent row");
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await new Promise((resolve) => setTimeout(resolve, 1_150));
      } finally {
        releaseAgent();
        await holder;
      }

      const updated = await write;
      expect(updated?.id).toBe(f.runId);

      const actions = await db
        .select()
        .from(issueRecoveryActions)
        .where(
          and(
            eq(issueRecoveryActions.companyId, f.companyId),
            eq(issueRecoveryActions.sourceIssueId, f.issueId),
          ),
        );
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({
        status: "active",
        kind: "active_run_watchdog",
        ownerType: "board",
        returnOwnerAgentId: f.agentId,
        cause: LEGACY_RECOVERY_CAUSE,
        fingerprint: `legacy-execution:${f.runId}`,
      });
    }, 30_000);

    it("retries and succeeds after losing a 40P01 deadlock on issue_recovery_actions insert", async () => {
      const f = await seedFailedLegacyRun();
      let agentLocked!: () => void;
      const locked = new Promise<void>((resolve) => {
        agentLocked = resolve;
      });

      const holder = db.transaction(async (tx) => {
        await tx.execute(sql`set local deadlock_timeout = '10s'`);
        await tx
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.id, f.agentId))
          .for("update");
        agentLocked();
        for (let waited = 0; ; waited += 25) {
          const blocked = await db.execute<{ pid: number }>(sql`
            select pid from pg_stat_activity
            where datname = current_database()
              and wait_event_type = 'Lock'
              and query like 'insert into "issue_recovery_actions"%'
          `);
          if (blocked.length > 0) break;
          if (waited > 10_000) throw new Error("insert into issue_recovery_actions never waited on the agent row");
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        // Complete the lock cycle against terminalizeLegacyExecution's
        // heartbeat_runs FOR UPDATE lock.
        await tx
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, f.runId))
          .for("update");
      });

      await Promise.race([locked, holder]);
      const updated = await terminalizeLegacyExecution({
        db,
        run: f.run,
        status: f.run.status,
        fromStatuses: [f.run.status],
      });
      await holder;

      expect(updated?.id).toBe(f.runId);
      const actions = await db
        .select()
        .from(issueRecoveryActions)
        .where(
          and(
            eq(issueRecoveryActions.companyId, f.companyId),
            eq(issueRecoveryActions.sourceIssueId, f.issueId),
          ),
        );
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({
        status: "active",
        kind: "active_run_watchdog",
        ownerType: "board",
        cause: LEGACY_RECOVERY_CAUSE,
        fingerprint: `legacy-execution:${f.runId}`,
      });
    }, 30_000);

    it("converges idempotently under concurrent terminalizeLegacyExecution calls", async () => {
      const f = await seedFailedLegacyRun();
      const results = await Promise.all([
        terminalizeLegacyExecution({ db, run: f.run, status: f.run.status, fromStatuses: [f.run.status] }),
        terminalizeLegacyExecution({ db, run: f.run, status: f.run.status, fromStatuses: [f.run.status] }),
        terminalizeLegacyExecution({ db, run: f.run, status: f.run.status, fromStatuses: [f.run.status] }),
      ]);
      expect(results.every((row) => row?.id === f.runId)).toBe(true);

      const actions = await db
        .select()
        .from(issueRecoveryActions)
        .where(
          and(
            eq(issueRecoveryActions.companyId, f.companyId),
            eq(issueRecoveryActions.sourceIssueId, f.issueId),
          ),
        );
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({
        cause: LEGACY_RECOVERY_CAUSE,
        fingerprint: `legacy-execution:${f.runId}`,
      });
    }, 30_000);

    it("preserves real DrizzleQueryError + PostgresError fields in Pino logs without leaking raw bound params", async () => {
      const f = await seedFailedLegacyRun();
      const secretMarker = "sk-ant-oat01-real-pg-param-canary";
      await db.insert(issueRecoveryActions).values({
        companyId: f.companyId,
        sourceIssueId: f.issueId,
        kind: "active_run_watchdog",
        status: "active",
        ownerType: "board",
        cause: LEGACY_RECOVERY_CAUSE,
        fingerprint: `legacy-execution:${f.runId}`,
        nextAction: "First action",
      });

      let caught: unknown;
      try {
        await db.insert(issueRecoveryActions).values({
          companyId: f.companyId,
          sourceIssueId: f.issueId,
          kind: "active_run_watchdog",
          status: "active",
          ownerType: "board",
          cause: LEGACY_RECOVERY_CAUSE,
          fingerprint: `legacy-execution:${f.runId}`,
          nextAction: secretMarker,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();

      const chunks: string[] = [];
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(chunk.toString());
          callback();
        },
      });
      const testLogger = pino(
        {
          redact: [...HTTP_LOG_REDACT_PATHS],
          serializers: { err: serializeLogError, error: serializeLogError },
        },
        stream,
      );
      testLogger.error(
        { err: new AggregateError([caught], "stranded-assignments could not settle"), queue: "stranded-assignments" },
        "Delivery reconciliation failed",
      );

      const raw = chunks.join("");
      expect(raw).not.toContain(secretMarker);
      expect(raw).not.toContain(f.issueId);

      const log = JSON.parse(raw.trim());
      const nested = log.err.aggregateErrors[0];
      expect(nested.type).toBe("DrizzleQueryError");
      expect(nested.params).toBeUndefined();
      expect(nested.cause).toMatchObject({
        type: "PostgresError",
        code: "23505",
        constraint_name: "issue_recovery_actions_active_source_uq",
        table_name: "issue_recovery_actions",
        schema_name: "public",
        severity: "ERROR",
        routine: "_bt_check_unique",
        detail: "Key (company_id, source_issue_id)=([REDACTED]) already exists.",
      });
    }, 30_000);
  },
);

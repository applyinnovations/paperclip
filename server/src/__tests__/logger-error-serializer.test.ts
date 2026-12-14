import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import request from "supertest";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { describe, expect, it } from "vitest";
import { HttpError } from "../errors.js";
import { errorHandler } from "../middleware/error-handler.js";
import { sanitizePostgresDetail, serializeLogError } from "../middleware/error-serializer.js";
import { HTTP_LOG_REDACT_PATHS } from "../middleware/http-log-redaction.js";
import { createHttpLogger } from "../middleware/logger.js";

class FakePostgresError extends Error {
  severity_local: string;
  severity: string;
  code: string;
  detail?: string;
  hint?: string;
  schema_name?: string;
  table_name?: string;
  column_name?: string;
  constraint_name?: string;
  routine?: string;
  parameters?: unknown[];

  constructor(fields: {
    message: string;
    code: string;
    severity?: string;
    severity_local?: string;
    detail?: string;
    hint?: string;
    schema_name?: string;
    table_name?: string;
    column_name?: string;
    constraint_name?: string;
    routine?: string;
    parameters?: unknown[];
  }) {
    super(fields.message);
    this.name = "PostgresError";
    this.code = fields.code;
    this.severity = fields.severity ?? "ERROR";
    this.severity_local = fields.severity_local ?? "ERROR";
    this.detail = fields.detail;
    this.hint = fields.hint;
    this.schema_name = fields.schema_name;
    this.table_name = fields.table_name;
    this.column_name = fields.column_name;
    this.constraint_name = fields.constraint_name;
    this.routine = fields.routine;
    this.parameters = fields.parameters;
  }
}

describe("serializeLogError", () => {
  it("preserves PostgreSQL driver metadata from DrizzleQueryError.cause inside AggregateError while stripping raw params and PII", () => {
    const secretParam = "sk-ant-oat01-super-secret-canary-value";
    const emailPii = "alice.private@example.com";
    const pgError = new FakePostgresError({
      message: 'duplicate key value violates unique constraint "issue_recovery_actions_active_source_uq"',
      code: "23505",
      severity: "ERROR",
      severity_local: "ERROR",
      detail: `Key (company_id, source_issue_id, email)=(comp-1, issue-1, ${emailPii}) already exists.`,
      schema_name: "public",
      table_name: "issue_recovery_actions",
      column_name: "source_issue_id",
      constraint_name: "issue_recovery_actions_active_source_uq",
      routine: "_bt_check_unique",
      parameters: [secretParam, emailPii],
    });
    const drizzleError = new DrizzleQueryError(
      'insert into "issue_recovery_actions" ("company_id", "source_issue_id") values ($1, $2) returning "id"',
      [secretParam, emailPii],
      pgError,
    );
    const aggregate = new AggregateError([drizzleError], "stranded-assignments could not settle");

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
        serializers: {
          err: serializeLogError,
          error: serializeLogError,
        },
      },
      stream,
    );

    testLogger.error({ err: aggregate, queue: "stranded-assignments" }, "Delivery reconciliation failed");

    const rawLine = chunks.join("");
    expect(rawLine).not.toContain(secretParam);
    expect(rawLine).not.toContain(emailPii);

    const log = JSON.parse(rawLine.trim());
    expect(log.queue).toBe("stranded-assignments");
    expect(log.err.type).toBe("AggregateError");
    expect(log.err.message).toBe("stranded-assignments could not settle");
    expect(log.err.aggregateErrors).toHaveLength(1);

    const nested = log.err.aggregateErrors[0];
    expect(nested.type).toBe("DrizzleQueryError");
    expect(nested.query).toBe(
      'insert into "issue_recovery_actions" ("company_id", "source_issue_id") values ($1, $2) returning "id"',
    );
    expect(nested.paramCount).toBe(2);
    expect(nested.params).toBeUndefined();
    expect(nested.message).not.toContain("params:");
    expect(nested.stack).not.toContain("params:");

    expect(nested.cause).toMatchObject({
      name: "PostgresError",
      code: "23505",
      severity: "ERROR",
      severity_local: "ERROR",
      schema_name: "public",
      table_name: "issue_recovery_actions",
      column_name: "source_issue_id",
      constraint_name: "issue_recovery_actions_active_source_uq",
      routine: "_bt_check_unique",
      detail: "Key (company_id, source_issue_id, email)=([REDACTED]) already exists.",
    });
    expect(nested.cause.parameters).toBeUndefined();
  });

  it("preserves nested cause chains, HttpError fields, Node error codes, and handles circular causes", () => {
    const leaf = new FakePostgresError({
      message: "canceling statement due to lock timeout",
      code: "55P03",
      table_name: "agents",
      routine: "LockErrorCleanup",
    });
    const middle = new DrizzleQueryError('insert into "issue_recovery_actions" values ($1)', ["x"], leaf);
    const outer = new Error("Recovery write failed", { cause: middle });

    const serialized = serializeLogError(outer) as Record<string, any>;
    expect(serialized.cause.type).toBe("DrizzleQueryError");
    expect(serialized.cause.cause).toMatchObject({
      code: "55P03",
      table_name: "agents",
      routine: "LockErrorCleanup",
    });

    const sqliteErr = Object.assign(new Error("unable to open database file"), {
      code: "ERR_SQLITE_ERROR",
      errcode: 14,
      errstr: "unable to open database file",
    });
    expect(serializeLogError(sqliteErr)).toMatchObject({
      type: "Error",
      code: "ERR_SQLITE_ERROR",
      errcode: 14,
      errstr: "unable to open database file",
    });

    const httpErr = new HttpError(422, "Blocking relations cannot contain cycles", {
      code: "blocking_cycle",
      token: "secret-detail-canary",
    });
    const serializedHttp = serializeLogError(httpErr) as Record<string, any>;
    expect(serializedHttp).toMatchObject({
      type: "HttpError",
      status: 422,
      details: {
        code: "blocking_cycle",
        token: "[REDACTED]",
      },
    });

    const cyclic: Error & { cause?: unknown } = new Error("loop");
    cyclic.cause = cyclic;
    const serializedCyclic = serializeLogError(cyclic) as Record<string, any>;
    expect(serializedCyclic.message).toBe("loop");
    expect(serializedCyclic.cause).toBeUndefined();
  });

  it("sanitizes PostgreSQL detail values for both Key and Failing row messages", () => {
    expect(
      sanitizePostgresDetail("Key (email)=(user@example.com) already exists."),
    ).toBe("Key (email)=([REDACTED]) already exists.");
    expect(
      sanitizePostgresDetail("Key (meta)=((nested) secret) is not present in table \"t\"."),
    ).toBe("Key (meta)=([REDACTED]) is not present in table \"t\".");
    expect(
      sanitizePostgresDetail("Failing row contains (uuid-1, null, secret-value, user@example.com)."),
    ).toBe("Failing row contains ([REDACTED]).");
    expect(
      sanitizePostgresDetail("Process 123 waits for ShareLock on transaction 456; blocked by process 789."),
    ).toBe("Process 123 waits for ShareLock on transaction 456; blocked by process 789.");
  });

  it("preserves DrizzleQueryError.cause through createHttpLogger (unwrapping pino-http wrapErrorSerializer)", async () => {
    const secretParam = "sk-ant-oat01-http-drizzle-canary";
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const baseLogger = pino(
      {
        redact: [...HTTP_LOG_REDACT_PATHS],
        serializers: {
          err: serializeLogError,
          error: serializeLogError,
        },
      },
      stream,
    );
    const app = express();
    app.use(createHttpLogger(baseLogger));
    app.get("/api/test-db-failure", (_req, _res, next) => {
      const pgErr = new FakePostgresError({
        message: 'insert or update on table "issue_recovery_actions" violates foreign key constraint',
        code: "23503",
        table_name: "issue_recovery_actions",
        constraint_name: "issue_recovery_actions_return_owner_agent_id_agents_id_fk",
        column_name: "return_owner_agent_id",
        routine: "ri_ReportViolation",
        detail: `Key (return_owner_agent_id)=(${secretParam}) is not present in table "agents".`,
      });
      next(new DrizzleQueryError('insert into "issue_recovery_actions" values ($1)', [secretParam], pgErr));
    });
    app.use(errorHandler);

    await request(app).get("/api/test-db-failure").expect(500);

    const raw = chunks.join("");
    expect(raw).not.toContain(secretParam);
    const log = JSON.parse(raw.trim());
    expect(log.err.type).toBe("DrizzleQueryError");
    expect(log.err.params).toBeUndefined();
    expect(log.err.cause).toMatchObject({
      code: "23503",
      table_name: "issue_recovery_actions",
      constraint_name: "issue_recovery_actions_return_owner_agent_id_agents_id_fk",
      column_name: "return_owner_agent_id",
      routine: "ri_ReportViolation",
      detail: 'Key (return_owner_agent_id)=([REDACTED]) is not present in table "agents".',
    });
  });
});

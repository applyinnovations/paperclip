import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { HttpError } from "../errors.js";
import { errorHandler } from "../middleware/error-handler.js";
import { HTTP_LOG_REDACT_PATHS } from "../middleware/http-log-redaction.js";
import { createHttpLogger } from "../middleware/logger.js";

async function logFor(method: "get" | "patch" | "post", path: string, route: string, thrown: unknown) {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  const app = express();
  app.use(express.json());
  app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
  app[method](route, () => {
    throw thrown;
  });
  app.use(errorHandler);
  const response = await request(app)[method](path).send({ title: "private title text" });
  return { response, raw: chunks.join(""), log: JSON.parse(chunks.join("").trim()) };
}

describe("HTTP access log error code (APP-4820)", () => {
  it("records the code, stage type and reason of an execution-stage 422 on res", async () => {
    const { response, raw, log } = await logFor(
      "patch",
      "/api/issues/issue-1",
      "/api/issues/:id",
      new HttpError(422, "The executor (Agent Smith) is the only participant of execution stage 2 (review)", {
        code: "execution_stage_unreachable",
        stageId: "stage-2",
        stageIndex: 1,
        stageType: "review",
        reason: "executor_is_only_participant",
      }),
    );
    expect(response.status).toBe(422);
    expect(response.body.code).toBe("execution_stage_unreachable");
    expect(log.res.statusCode).toBe(422);
    expect(log.res.errorCode).toBe("execution_stage_unreachable");
    expect(log.res.errorStageType).toBe("review");
    expect(log.res.errorStageReason).toBe("executor_is_only_participant");
    expect(JSON.stringify(log.res)).not.toContain("Agent Smith");
    expect(raw).not.toContain("private title text");
  });

  it("records only the code for an error that names no execution stage", async () => {
    const { log } = await logFor(
      "post",
      "/api/issues/issue-1/comments",
      "/api/issues/:id/comments",
      new HttpError(409, "Conflict", { code: "issue_checkout_conflict", reason: "free_form_reason" }),
    );
    expect(log.res.statusCode).toBe(409);
    expect(log.res.errorCode).toBe("issue_checkout_conflict");
    expect(log.res).not.toHaveProperty("errorStageType");
    expect(log.res).not.toHaveProperty("errorStageReason");
  });

  it("records the code of a 5xx HttpError", async () => {
    const { log } = await logFor(
      "get",
      "/api/companies/company-1/models",
      "/api/companies/:companyId/models",
      new HttpError(503, "Provider catalog unavailable", { code: "provider_catalog_unavailable" }),
    );
    expect(log.res.statusCode).toBe(503);
    expect(log.res.errorCode).toBe("provider_catalog_unavailable");
  });

  it("does not record a code that is free text rather than an identifier", async () => {
    const { response, log } = await logFor(
      "patch",
      "/api/issues/issue-1",
      "/api/issues/:id",
      new HttpError(422, "Rejected", { code: "contains spaces and secret-value", stageType: "review" }),
    );
    expect(response.status).toBe(422);
    expect(log.res.statusCode).toBe(422);
    expect(log.res).not.toHaveProperty("errorCode");
    expect(log.res).not.toHaveProperty("errorStageType");
  });

  it("adds nothing to res for an error without a code", async () => {
    const { log } = await logFor("get", "/api/issues/issue-1", "/api/issues/:id", new HttpError(404, "Not found"));
    expect(log.res.statusCode).toBe(404);
    expect(log.res).not.toHaveProperty("errorCode");
  });
});

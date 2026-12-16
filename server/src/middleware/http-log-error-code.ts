/**
 * The error code of a failed API response, recorded on the HTTP access log's
 * `res` object (`res.errorCode`, and for an error that names an execution
 * stage, `res.errorStageType` / `res.errorStageReason`). Log queries can then
 * count rejections by code, e.g. `422 execution_stage_unreachable`, instead of
 * seeing only the status.
 *
 * Only identifier-shaped strings are recorded: error codes are constants, and
 * a value with spaces or other free text is dropped rather than logged.
 */
export interface ResponseLogErrorCode {
  errorCode: string;
  errorStageType?: string;
  errorStageReason?: string;
}

const STRUCTURED_IDENTIFIER = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;

const recorded = new WeakMap<object, ResponseLogErrorCode>();

function identifier(value: unknown): string | undefined {
  return typeof value === "string" && STRUCTURED_IDENTIFIER.test(value) ? value : undefined;
}

/**
 * Record the code the error handler is about to send. `details` is the error's
 * details object; its `stageType` and `reason` are recorded only when it names
 * an execution stage.
 */
export function setResponseLogErrorCode(
  res: object,
  code: unknown,
  details?: Record<string, unknown> | null,
): void {
  const errorCode = identifier(code);
  if (!errorCode) return;
  const errorStageType = identifier(details?.stageType);
  const errorStageReason = errorStageType ? identifier(details?.reason) : undefined;
  recorded.set(res, {
    errorCode,
    ...(errorStageType ? { errorStageType } : {}),
    ...(errorStageReason ? { errorStageReason } : {}),
  });
}

/** The fields to merge into the logged `res`, or an empty object. */
export function responseLogErrorCode(res: unknown): Partial<ResponseLogErrorCode> {
  return res && typeof res === "object" ? (recorded.get(res) ?? {}) : {};
}

import type { AdapterEnvironmentTestResult } from "@paperclipai/adapter-utils";

// Adapter check codes are fixed identifiers; anything else is dropped so only
// codes, never check messages or provider text, reach the logs.
const safeCheckCode = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/;
const MAX_CHECK_CODES = 16;

/** The failed (non-info) check codes of a harness test, to attach to its error. */
export function harnessFailureCheckCodes(result: AdapterEnvironmentTestResult): { checkCodes: string[] } {
  return { checkCodes: [...new Set(result.checks.filter(check => check.level !== "info").map(check => check.code)
    .filter(code => safeCheckCode.test(code)))].slice(0, MAX_CHECK_CODES) };
}

/** The failed adapter check codes a harness test attached to an error (or its
 * cause chain), for logs: identifier-shaped codes only, never check messages. */
export function lifecycleFailureCheckCodes(error: unknown): { checkCodes?: string[] } {
  let candidate = error;
  for (let depth = 0; depth < 5 && candidate && typeof candidate === "object"; depth++) {
    const { checkCodes, cause } = candidate as { checkCodes?: unknown; cause?: unknown };
    if (Array.isArray(checkCodes)) {
      const codes = checkCodes.filter((code): code is string => typeof code === "string" && safeCheckCode.test(code))
        .slice(0, MAX_CHECK_CODES);
      return codes.length ? { checkCodes: codes } : {};
    }
    candidate = cause;
  }
  return {};
}

import { afterEach, beforeEach } from "vitest";
import {
  collectRunFailureHostTokenSecrets,
  collectRunFailureSecretValues,
  redactRunFailureSecretValues,
} from "../../services/run-failure-diagnostics.js";

export function enableRunFailureReporting(): void {
  let previousMode: string | undefined;
  beforeEach(() => {
    previousMode = process.env.PAPERCLIP_SENTRY_RUN_FAILURES;
    process.env.PAPERCLIP_SENTRY_RUN_FAILURES = "unexpected";
  });
  afterEach(() => {
    if (previousMode === undefined) delete process.env.PAPERCLIP_SENTRY_RUN_FAILURES;
    else process.env.PAPERCLIP_SENTRY_RUN_FAILURES = previousMode;
  });
}

/**
 * Hide, for each test in the calling suite, the host environment variables
 * the run-failure redactor would mask inside `text`.
 *
 * The redactor treats a short host value under an unrecognized name as a
 * private whole token. A CI shell that happens to export such a value equal
 * to `test` therefore turns `heartbeat-process-recovery.test.ts` into
 * `heartbeat-process-recovery.***REDACTED***.ts` in every report, and a test
 * that checks the reported stack names its own file fails on that host only.
 * The redaction is correct; the test environment is what varies. Each
 * variable is judged with the redactor's own rules, one at a time, so only
 * the ones that would change `text` are hidden, and they are restored after
 * each test.
 */
export function hideHostEnvironmentRedactedIn(text: string): void {
  const hidden = new Map<string, string>();
  beforeEach(() => {
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value !== "string") continue;
      const env = { [key]: value };
      const redacted = redactRunFailureSecretValues(
        text,
        collectRunFailureSecretValues(env, [], { hostProcess: true }),
        collectRunFailureHostTokenSecrets(env),
      );
      if (redacted === text) continue;
      hidden.set(key, value);
      delete process.env[key];
    }
  });
  afterEach(() => {
    for (const [key, value] of hidden) process.env[key] = value;
    hidden.clear();
  });
}

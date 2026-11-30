import { describe, expect, it } from "vitest";
import { createEmbeddedPostgresLogBuffer, formatEmbeddedPostgresError } from "./embedded-postgres-error.js";

describe("formatEmbeddedPostgresError", () => {
  it("identifies semaphore exhaustion without recommending SQL lock changes", () => {
    const error = formatEmbeddedPostgresError(new Error(), {
      fallbackMessage: "startup failed",
      recentLogs: ["FATAL: could not create semaphores: No space left on device", "DETAIL: semget(123, 17, 03600)"],
    });
    expect(error.message).toContain("operating-system semaphores");
    expect(error.message).toContain("integration tests must not be skipped");
    expect(error.message).toContain("not disk exhaustion or a SQL lock limit");
  });
  it("adds a shared-memory hint when initdb logs expose the real cause", () => {
    const error = formatEmbeddedPostgresError("Postgres init script exited with code 1.", {
      fallbackMessage: "Failed to initialize embedded PostgreSQL cluster",
      recentLogs: [
        "running bootstrap script ...",
        "FATAL:  could not create shared memory segment: Cannot allocate memory",
        "DETAIL:  Failed system call was shmget(key=123, size=56, 03600).",
      ],
    });

    expect(error.message).toContain("could not allocate shared memory");
    expect(error.message).toContain("kern.sysv.shm");
    expect(error.message).toContain("could not create shared memory segment");
  });

  it("names the missing glibc loader when the bundled binary cannot be spawned", () => {
    const spawnError = Object.assign(
      new Error("spawn /repo/node_modules/@embedded-postgres/linux-x64/native/bin/initdb ENOENT"),
      { code: "ENOENT" },
    );
    const error = formatEmbeddedPostgresError(spawnError, {
      fallbackMessage: "embedded Postgres startup failed",
    });

    expect(error.message).toContain("initdb ENOENT");
    expect(error.message).toContain("/lib64/ld-linux-x86-64.so.2");
    expect(error.message).toContain("PAPERCLIP_TEST_POSTGRES_ADMIN_URL");

    const rewrapped = formatEmbeddedPostgresError(error, { fallbackMessage: "probe failed" });
    expect(rewrapped.message.split("could not be executed").length).toBe(2);
  });

  it("keeps only recent non-empty log lines in the collector", () => {
    const buffer = createEmbeddedPostgresLogBuffer(2);
    buffer.append("line one\n\n");
    buffer.append("line two");
    buffer.append("line three");

    expect(buffer.getRecentLogs()).toEqual(["line two", "line three"]);
  });
});

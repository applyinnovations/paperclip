# Native runner diagnostics never crash the server on a failed run-log append (APP-7505)

- Branch: `APP-7505-build-prevent-unhandled-enospc-rejection-in-onsessionquarantined-from-crashing-paperclip-server`
- Upstream status: Not yet offered; generic upstream bugfix (the same `void options.onSessionQuarantined?.(reason)` inside a synchronous `try` is on upstream `master`)
- Disposition: upstream-pr — offer both hunks as one upstream PR and drop this record when upstream ships an equivalent guard
- Review-by: 2027-03-17
- Why-not-Layer-0: the defect is in the Runner's `executeNativeSession` cleanup and in the server's native executor callbacks; no plugin, deployment or config seam observes or wraps those callbacks, and no existing record covers native-runtime diagnostic writes

The Paperclip server exited with code 1 on 2026-12-08 (APP-5907) and again on 2026-12-16 05:01Z (APP-7503) while the run-log volume was full. `quarantineSession` in `packages/paperclip-runner/src/native-session-runtime.ts` fired `onSessionQuarantined` as `void options.onSessionQuarantined?.(reason)` inside a synchronous `try`. That `try` caught a synchronous throw but not an asynchronous rejection. The server's observer awaited `onLog`, which on a `local_file` run log rejects with the `fs.appendFile` error. The `ENOSPC` rejection escaped as an `unhandledRejection` and Node terminated the process.

The Runner still calls the observer synchronously, before `onSession(null)`. It now also attaches a rejection handler to any promise the observer returns, so neither failure mode can stop provider cleanup or reach the process. The `onSession(null)` owner notification on the same path gets the same guard: it is typed `void`, but the server passes an `async` handler, so its rejection could escape in the same way. In `server/src/services/native-runtime/native-session-executor.ts`, `createNativeRunnerDiagnosticLog` builds the quarantine, post-completion-enrichment and continuity-break log lines. A failed append is logged as `logger.warn` "Native runner diagnostic log append failed" with `err`, `companyId`, `runId` and `diagnostic`, and does not reject. A failed continuity-break append therefore no longer fails recovery. The `run-output.ts` `onLog` contract is unchanged: other callers still see local-file write errors.

After deployment, confirm in Loki (`{namespace="paperclip",container="paperclip"}`) that a full run-log volume produces the warning above and no `ENOSPC` exit, and that the `paperclip` container shows no restarts caused by `onSessionQuarantined` rejections.

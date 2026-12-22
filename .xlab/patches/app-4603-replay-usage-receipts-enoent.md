# Treat ENOENT in replayUsageReceipts as already consumed

- Branch: `APP-4603-treat-enoent-in-replayusagereceipts-as-already-consumed-not-a-failure`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr
- Review-by: 2027-03-21
- Why-not-Layer-0: `replayUsageReceipts` is a core accounting spool recovery loop inside `server/src/services/usage-receipts.ts`; a plugin, container image, or deployment config cannot change how it classifies `ENOENT` errors from `fs.lstat` or `fs.readFile`.

When `replayUsageReceipts` lists spool entries with `fs.readdir`, the live
capture path (`spoolUsageReceipt` -> `persistUsageReceipt` -> `fs.rm`) can
consume and unlink an entry before replay reads it. Previously, `ENOENT` from
`fs.lstat` or `fs.readFile` incremented `failed`, attempted a `retry-*` rename,
and logged an error (`Accounting spool receipt remains pending`). Wrapping the
`fs.lstat`/`fs.readFile` step in its own `try`/`catch` logs `ENOENT` at debug
level and continues without counting a failure or attempting rotation, while
keeping all other errors (including any error raised inside
`persistUsageReceipt`) on the existing failure path.

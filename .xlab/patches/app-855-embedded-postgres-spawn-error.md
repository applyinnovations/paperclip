# Embedded Postgres fails fast when `initdb` or `postgres` cannot be spawned

- Branch: `APP-741-agent-sandbox-can-t-run-db-backed-server-tests-or-server-typecheck-locally` ([#132](https://github.com/applyinnovations/paperclip/pull/132))
- Upstream status: Not yet offered; generic, also a fix for embedded-postgres itself
- Disposition: upstream-pr

Extends upstream's `patches/embedded-postgres@18.1.0-beta.16.patch`. `initialise()` resolved only on the `initdb` child's `exit`, but a failed spawn (`ENOENT`, e.g. an image with no `/lib64/ld-linux-x86-64.so.2`) emits only `error` and `close`, so every `describeEmbeddedPostgres` suite hung with no output until something killed it. Both spawns now reject on `error`: the suite fails in about 5 s with `spawn …/initdb ENOENT`

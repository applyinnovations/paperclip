# Server vitest workers from env (`PAPERCLIP_VITEST_MAX_WORKERS`)

- Branch: `APP-1078-paperclip-sandbox-size-build-runs-at-4-cpu-12-gi-and-run-server-vitest-with-n-1-workers`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — an env-read `maxWorkers` in `server/vitest.config.ts` is generic

Server tests are CPU-bound once embedded Postgres runs in sandboxes: a 12-file slice took 526 s at `maxWorkers: 1` on 2 CPUs, about 44 s a file, so a 600 s agent command fits about 12 files (APP-1078). `server/vitest.config.ts` now reads `maxWorkers` from the env var (a positive integer, or `auto` = cgroup CPUs - 1, min 1); unset it stays 1, and CI's serialized shards still pass `--maxWorkers=1`. Each file has its own embedded Postgres, so files can run side by side

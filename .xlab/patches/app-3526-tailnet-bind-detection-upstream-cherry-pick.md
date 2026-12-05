# Upstream cherry-pick: detect the tailnet bind host only when the bind reads it, once per process (`1d52436bf8`)

- Branch: `APP-3526-fix-l5gmd-heartbeat-run-wait-test-failures-group-2`
- PR: [applyinnovations/paperclip#298](https://github.com/applyinnovations/paperclip/pull/298)
- Upstream status: Upstream's own commit [`1d52436bf8`](https://github.com/paperclipai/paperclip/commit/1d52436bf8e81608ffa7cf26d598883872ac874a) ([paperclipai/paperclip#20843](https://github.com/paperclipai/paperclip/pull/20843)), on upstream `master`, cherry-picked with `-x` ahead of the next checkpoint
- Disposition: drop-on-upstream

`loadConfig()` ran `tailscale ip -4` through `execFileSync` on every call, and `getStorageService()` calls it on every use (APP-3427). In a CPU profile of the `heartbeat-workspace-busy` three-siblings test, that synchronous spawn took 2.0 s of the test's 8 s on-CPU time, with the event loop blocked for all of it. This was one of the two causes of the 15 s timeouts in the nightly `test-full-l5gmd` (2 Dec, xlab `e3740912`); the test-side fixes are in `app-3526-fix-l5gmd-heartbeat-run-wait-test-failures-group-2.md`.

Upstream's fix detects the address only when the bind reads it, once per process. It is cherry-picked byte for byte with its regression test and benchmark. The only conflict was context in `config.ts` (our `parseStrictBooleanEnv` next to the new cache variable).

## Footprint

| File | Upstream? |
| --- | --- |
| `server/src/config.ts` | yes, upstream's lines |
| `server/src/__tests__/config-tailnet-bind-detection.test.ts` | yes, upstream's file |
| `server/scripts/benchmark-config-load.ts` | yes, upstream's file |
| `doc/DEVELOPING.md` | yes, upstream's lines |

**Removal:** at the upstream checkpoint that contains `1d52436bf8`, take upstream's side of every file above and delete this record.

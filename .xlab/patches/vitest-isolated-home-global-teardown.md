# Remove isolated server vitest PAPERCLIP_HOME directories in a global teardown

- Branch: `APP-3259-remove-isolated-vitest-paperclip_home-directories-when-forked-workers-exit`
- Upstream status: Not yet offered
- Disposition: upstream-pr — the leak and the fix are generic upstream test-harness code
- Review-by: 2027-03-22
- Why-not-Layer-0: Isolated per-worker `PAPERCLIP_HOME` creation and teardown live in upstream's server vitest harness (`server/vitest.config.ts`, `server/src/__tests__/setup-supertest.ts`, `server/src/__tests__/helpers/isolated-test-home.ts`); a plugin, container image, or deployment config cannot register a vitest `globalSetup` or nest worker homes under a per-run root.

Upstream's `server/src/__tests__/setup-supertest.ts` gives each vitest worker its own `PAPERCLIP_HOME` from `createIsolatedTestHome()` (`server/src/__tests__/helpers/isolated-test-home.ts`) and removes it on `process.once("exit")`. Vitest's `forks` pool can end a worker without firing `exit`, so every server test file leaked an empty `/tmp/paperclip-vitest-home-*` directory (37 from one `src/services/heartbeat/` run, APP-3259).

The fix adds `server/src/__tests__/global-setup-isolated-test-homes.ts`, registered as `globalSetup` in `server/vitest.config.ts`. It creates a per-run `paperclip-vitest-homes-*` root with the same helper, hands its path to workers through `provide`/`inject`, and its teardown removes the root from the main process after every worker has finished. That keeps asynchronous heartbeat state alive until the workers are gone, and it still cleans up when a worker is killed. `createIsolatedTestHome(prefix?, parent?)` gains optional arguments; with no argument, and in configs without the global setup (for example `tests/lifecycle-baseline`), homes stay in `os.tmpdir()`. The replaced-directory guard and the per-worker `exit` cleanup are unchanged.

`scripts/ci/vitest-selection-graph.mjs` pins content hashes of the reviewed setup files, so both hashes and their matching `scripts/ci/fixtures/*.reviewed.txt` fixtures are updated with this change.

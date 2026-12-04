# Plugin `issues.list` windows `limit`/`offset` once, so offset paging returns every page

- Branch: `APP-2912-plugin-issues-list-applies-offset-twice-so-pages-after-the-first-read-empty` ([#279](https://github.com/applyinnovations/paperclip/pull/279))
- Upstream status: Not yet offered; generic bug fix, upstream candidate
- Disposition: keep-minimal

The plugin host's `issues.list` passed `limit`/`offset` to `issuesService.list`, which applies them in SQL, and then sliced the returned page again with `applyWindow`. The offset was applied twice: `list({ limit: 500, offset: 500 })` returned `[]` when issues 501-1000 existed, and any `0 < offset < limit` dropped the first `offset` rows of the page. Plugins that page by offset stopped after page 1. The host now normalises the window with its existing `parseWindowValue` and passes it to the service once. Two host behaviours stay as before: string window values still work, and `limit: 0` still returns `[]`. The SQL read filter still runs before the window, so private issues never take a page slot. The other `applyWindow` call sites (companies, projects, agents, goals) fetch unwindowed lists and stay unchanged. No schema or API change.

## Where it lives

- `server/src/services/plugin-host-services.ts`: the `issues.list` handler in `buildHostServices` (about 10 lines).
- `server/src/__tests__/plugin-orchestration-apis.test.ts`: one appended regression case (7 readable and 3 private issues, offsets 0/3/6/9 and 1, and no window).

## Why keep-minimal and not a seam

This is a correctness fix in upstream code (layer 2), not a feature or a policy choice. The bug is inside the inline `issues.list` handler and uses its locals (the normalised params, `readCondition`). A config seam would only switch a bug fix on or off, and a plugin cannot change how the host windows its own API. Moving the handler out of `buildHostServices` would add more fork surface than the fix. The test uses that file's existing plugin-host harness, so it stays there. Offer it upstream as is; drop this record when upstream carries an equivalent fix.

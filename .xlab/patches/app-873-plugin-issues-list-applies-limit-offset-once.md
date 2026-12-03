# Plugin `issues.list` applies `limit`/`offset` once (APP-872)

- Branch: `APP-873-build-plugin-issues-list-applies-limit-offset-once-app-872` ([#146](https://github.com/applyinnovations/paperclip/pull/146))
- Upstream status: Shipped upstream in [paperclipai/paperclip#16327](https://github.com/paperclipai/paperclip/pull/16327) (`92e3ad1de`), not yet in our checkpoint
- Disposition: drop-on-upstream

The plugin host handler passed `limit`/`offset` to `issues.list`, which pages in SQL, and then sliced the result again with `applyWindow`, so every page after the first skipped `offset` rows twice and plugins paging through issues missed rows. No schema change.

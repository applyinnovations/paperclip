# Plugin `issues.list` applies `limit`/`offset` once (APP-872)

- Branch: `APP-873-build-plugin-issues-list-applies-limit-offset-once-app-872` ([#146](https://github.com/applyinnovations/paperclip/pull/146))
- Upstream status: Shipped upstream in [paperclipai/paperclip#16327](https://github.com/paperclipai/paperclip/pull/16327) (`92e3ad1de`); not yet in our checkpoint
- Disposition: drop-on-upstream

The plugin host handler passed `limit`/`offset` to `issues.list`, which pages in SQL, and then sliced the result again with `applyWindow`, so every page after the first skipped `offset` rows twice and plugins paging through issues missed rows. No schema change.

Placement: upstream already fixed this. We carry upstream's commit `92e3ad1de` cherry-picked unchanged: the handler hunk in `plugin-host-services.ts` and upstream's regression test in `plugin-orchestration-apis.test.ts`. The next checkpoint intake that reaches `92e3ad1de` brings identical hunks, so it merges without conflict; that intake deletes this file. Our extra regression (private issues interleaved between pages, numeric-string `limit`/`offset`) is in a new file of our own, `server/src/__tests__/plugin-issues-list-paging.test.ts`, so it adds nothing to upstream test files. Keep that file after the intake: it covers cases upstream's test does not.

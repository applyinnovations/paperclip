# Browser Use session leases use the database clock only

- Branch: `APP-1721-fix-new-test-full-failures-run-trust-preset-and-browser-use-connection-date-dependent` ([#229](https://github.com/applyinnovations/paperclip/pull/229))
- Upstream status: Not yet offered; generic upstream bug fix (upstream `master` has the same app-clock lease code)
- Disposition: keep-minimal

Why `keep-minimal`: the bug is in upstream's own lease queries inside
`browserUseService` (`server/src/services/browser-use.ts`): five "lease free"
predicates and the lease issue and renewal values. No seam can change the SQL
those queries run, so the fix has to replace those lines. It is already as
small as it can be: two module-level helpers (`sessionLeaseFree`,
`nextSessionLease`) and one-for-one replacements, which shrinks the upstream
file by 9 lines. It is a generic fix, so it should be offered upstream. Agent
GitHub App tokens can't open pull requests on `paperclipai/paperclip`, so a
person with an upstream account has to open it. Once it is open, switch to
`upstream-pr` and link it here; when upstream ships it, switch to
`drop-on-upstream`. The `browser-use-connection.test.ts` cases are additions
to an upstream test file and go upstream with the fix.

The Browser Use reconciler wrote a session's `lease_until` from the app clock
(`Date.now() + 180s`) and checked "lease free" against the app clock, but its
lease fence (`sessionLeaseFence`) compares `lease_until > clock_timestamp()` on
the database clock. When the app clock runs more than 180 s behind Postgres,
every lease it takes already looks expired to the fence, so `reconcile()` exits
before polling and the session's runs are never accounted. When the app clock
runs ahead, leases outlive their 180 s window. The nightly `test-full` caught it
on 1 Dec 2026: `browser-use-connection.test.ts` pins `Date` to 30 Nov 2026 and
started failing once the real (database) date passed it. Leases are now issued,
renewed and checked for freedom with `clock_timestamp()`, matching the fence.
The test adds cases with the app clock far behind and far ahead of the database
on the last and first day of a month.

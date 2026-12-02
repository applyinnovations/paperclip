# Browser Use session leases use the database clock only

- Branch: `APP-1721-fix-new-test-full-failures-run-trust-preset-and-browser-use-connection-date-dependent` ([#229](https://github.com/applyinnovations/paperclip/pull/229))
- Upstream status: Not yet offered; generic upstream bug fix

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

# Bound background workspace eviction and release unused bootstrap copies

- Branch: `APP-6412-build-prevent-disk-watermark-evictor-lock-starvation-and-bootstrap-failure-sandbox-workspace-leaks-paperclip`
- Upstream status: Not yet offered
- Disposition: upstream-pr

A single busy project stalled disk reclamation. Background sweeps now try each source without waiting, remember contention within the sweep, and use a short pressure-window retry backoff (`PRESSURE_RETRY_MS`) instead of a 1-hour backoff on transient lock contention. Finalization probes reset the database idle clock, so a separate five-minute lease caps ownership. Expiration ignores closed siblings, retires unbound `active`/`idle`/`in_review` same-issue duplicates of a bound checkout in either visit order, allows cache eviction and safe reopen of managed `.paperclip/worktrees/` checkouts with versioned branch ownership (`gitBranchOwnershipVersion: 1`, preserving `createdByRuntime: false` so branches are never deleted), and classifies worktree directories missing `.git` as `not_linked_worktree` without walking up into parent repositories.

A failed bootstrap with no provider activity leaves the host baseline intact. Release the prepared sync, destroy the sandbox, and remove only the unused attempt after its last consumer leaves. A held recovery run must not repeat an incompatible provider pack.

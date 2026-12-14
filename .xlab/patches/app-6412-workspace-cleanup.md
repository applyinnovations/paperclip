# Bound background workspace eviction and release unused bootstrap copies

- Branch: `APP-6412-build-prevent-disk-watermark-evictor-lock-starvation-and-bootstrap-failure-sandbox-workspace-leaks-paperclip`
- Upstream status: Not yet offered
- Disposition: upstream-pr

A single busy project stalled disk reclamation. Background sweeps now try each source without waiting and remember contention within the sweep. Finalization probes reset the database idle clock, so a separate five-minute lease caps ownership. Expiration ignores closed siblings and retires unbound idle duplicates of a terminal task's bound checkout.

A failed bootstrap with no provider activity leaves the host baseline intact. Release the prepared sync, destroy the sandbox, and remove only the unused attempt after its last consumer leaves. A held recovery run must not repeat an incompatible provider pack.

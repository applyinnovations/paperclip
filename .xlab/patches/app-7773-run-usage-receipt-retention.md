# Bound the usage receipt journal after accounting settles

- Branch: `APP-7773-build-add-two-tier-bounded-retention-for-run_usage_receipts-paperclip`
- Upstream status: Candidate for upstream after deployment verification.
- Disposition: upstream-pr
- Review-by: 2027-01-15
- Why-not-Layer-0: A plugin cannot lock the accounting run, inspect finalization and journal rows in the same delete statement, or register a drain-aware delivery deadline. Event retention has different eligibility and preservation rules.

The server checks up to 50 runs per batch, deletes up to 500 rows and
limits each sweep to 20 batches. The default dry run measures both tiers.
After seven days, keep source maxima, exact handoff fences, referenced
receipts and unfenced non-owner evidence needed to deduplicate late deltas.
After 90 days, remove the remaining receipts. Both tiers require settled
accounting and finalization. The worker never edits accounting records.

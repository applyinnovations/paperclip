# Bound workspace restore I/O and stop fenced finalizers

- Branch: `APP-7755-build-parallelize-workspace-restore-merge-exclude-regenerable-dirs-and-propagate-finalization-abortsignal-paper`
- Upstream status: Not yet offered
- Disposition: upstream-pr
- Review-by: 2027-03-15
- Why-not-Layer-0: The adapter owns snapshot comparison, ordered writes and checkpoint exclusions. Only the core finalizer has the lease signal. Plugins and deployment settings cannot change these operations. APP-7331 bounds retries but does not govern work inside an attempt.

Skip identical files on retry (rewritten repository settings are always
written). Writes and deletions stay sequential on upstream's `ReadOnlyFolders`
helper, which opens one parent folder's permissions at a time: checkpoint
`1aadbd1962a8` removed the fork's 24-way batches (`applyIndependentEntries`)
and the fork test asserts a peak write concurrency of 1. Measuring whether to
reintroduce bounded concurrency is APP-8200. Omit
regenerable directories from default sandbox transfers. Pass lease cancellation
through live and resumed saves, snapshots and merge operations. Keep the lock
until started writes settle and clean up unpublished temporary files.

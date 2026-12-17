# Recover workspace finalization after exclusive server replacement

- Branch: APP-5568-build-add-opt-in-paperclip_single_replica-postgres-advisory-lock-lease-to-auto-resume-workspace-finalization-on
- Upstream status: Proposed for upstream review after restart verification
- Disposition: upstream-pr
- Review-by: 2027-02-15
- Why-not-Layer-0: A plugin cannot fence startup before admission or revalidate the saved result inside the server's ownership transaction. Existing runner adoption patches do not own copyback.

APP-5568 (part of APP-5543) adds a default-off writer lease for deployments
that stop the previous container and all of its children before replacement.
The new server checks its dedicated PostgreSQL session and accepts prior
receipts without an epoch during rollout. APP-7686 adds structured server logs
when the single-replica writer lease is acquired and when a held workspace
finalization auto-resumes after verifying the prior owner stopped, plus
end-to-end coverage proving terminal run transition, issue checkout release,
and recovery-action resolution. Remove this patch when upstream supports
equivalent exclusive writer proof for active and retained copyback.

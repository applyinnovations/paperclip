# Recover workspace finalization after exclusive server replacement

- Branch: APP-5568-build-add-opt-in-paperclip_single_replica-postgres-advisory-lock-lease-to-auto-resume-workspace-finalization-on · [APP-7812 PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-7812-build-allow-single-replica-writer-lease-to-recover-cross-boot-workspace-source-holds-after-pod-replacement-pape) · [APP-8305 PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-8305-build-recover-unreadable-workspace-source-holds-under-paperclip_single_replica-and-expose-persistent-quarantine)
- Upstream status: Proposed for upstream review after restart verification
- Disposition: upstream-pr
- Review-by: 2027-02-15
- Why-not-Layer-0: A plugin cannot fence startup before admission or revalidate the saved result inside the server's ownership transaction. Existing runner adoption patches do not own copyback.

APP-5568 (part of APP-5543) adds a default-off writer lease for deployments
that stop the previous container and all of its children before replacement.
The new server checks its dedicated PostgreSQL session and accepts prior
receipts without an epoch during rollout. Remove this patch when upstream
supports equivalent exclusive writer proof for active and retained copyback.

APP-7812 exposes the cached boot identity for workspace source hold stamps.
Reclaiming a hold requires live session verification when process proof is insufficient.
Enable this mode only where replacement stops all prior filesystem writers.

APP-8305 uses the same live writer check for unreadable holds. The check
must confirm this database client and boot. A running local holder of the
same key still prevents replacement. Recovery writes a normal v1 record
atomically and logs the lease proof with null prior identity fields.

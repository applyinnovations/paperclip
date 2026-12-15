# Provider artifact wait and recovery

- Branch: `APP-6647-build-digest-stamped-provider_artifact_wait-lane-and-auto-recovery-on-digest-change-paperclip`
- Upstream status: Generic change, not yet offered
- Disposition: upstream-pr

APP-6647 implements the first part of APP-6642. A provider pack mismatch during fresh bootstrap used to block tasks indefinitely after a rollout. The native coordinator now releases its claim before heartbeat schedules an uncharged probe. Probes use existing dispatch deadlines ten minutes apart. The first hour on one pack and image pair, a second failed pair, or a scheduling refusal ends the wait. The Board hold and agent error identify the failing environment and artifacts.

Startup, an environment update and successful pack verification trigger reconciliation. Legacy failures use the run environment or lease. Missing or unavailable identities leave the hold in place. The recovery transaction checks the block version, assignment and prior digest attempts. It records a pending continuation for normal admission and deduplication. A persisted Runner refusal stays permanent. No migration or recurring scan is required.

After deployment inspect `provider_artifact_auto_recovery.completed` counts and the issue activity. Check that each restored task has one continuation for the new digest and that a repeated startup does not enqueue another. Investigate `provider_artifact_hold.escalated` for persistent mismatches.

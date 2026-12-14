# Keep native completion on the configured review stage

- Branch: `APP-6710-build-stage-aware-native-finish-rejection-and-http-409-guidance-for-configured-review-stages-paperclip`
- Upstream status: Not yet offered
- Disposition: upstream-pr

An agent that counts PR review and merge as unfinished work can request a
separate confirmation and miss the configured reviewer. Native finish now
rejects that report with the same instructions as the execution-lock HTTP
409. A corrected done report still enters the existing stage. The reviewer
and any required commit SHA stay under the execution policy.

The generic fix covers stage participants and pull request deliverables.
The fork also checks the flag introduced by `app-712-require-reviewed-sha.md`.
Drop this patch when upstream covers both entry points and retain the flag
check only while the fork needs it.

# Bounded post-run restore commands and readable sandbox exec failures (APP-762)

- Branch: `APP-774-build-bound-post-run-git_export-timeout-and-decode-runner-stderr-app-762` ([#140](https://github.com/applyinnovations/paperclip/pull/140))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic export timeout

Post-run `git_export`, checkpoint capture and the workspace tarball inherited the whole run budget (`spec.timeoutMs`, 60 min); they now run under `POST_RUN_RESTORE_COMMAND_TIMEOUT_MS` (10 min, capped by the run budget). The Kubernetes provider turned non-Error `Exec.exec` rejections (`ws` ErrorEvent, `V1Status`) into `stderr: [object Object]` via `String(err)`, which hid that the sandbox had already died at its run budget; `describeExecError` now renders them, `formatFailedCommandOutput` decodes Buffer/Error/object output, and a timed-out command reports `timed out after Nms` instead of `exit code null`

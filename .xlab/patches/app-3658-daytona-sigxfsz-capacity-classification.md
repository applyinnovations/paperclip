# Classify SIGXFSZ explicitly in Daytona outbound capacity scripts (APP-3658)

- Branch: `APP-3658-fix-daytona-archive-export-capacity-regressions-in-test-full`
- Upstream status: Not yet offered. Generic bugfix in upstream's `@paperclipai/plugin-daytona` (`file-sync.ts` and `file-sync-capacity.test.ts`); offer upstream and drop on intake once accepted.
- Disposition: upstream-pr
- Review-by: 2027-03-16
- Why-not-Layer-0: The bug is in the inline POSIX `sh` commands emitted by the bundled `@paperclipai/plugin-daytona` provider (`packages/plugins/sandbox-providers/daytona/src/file-sync.ts`) and its regression suite (`file-sync-capacity.test.ts`). Deployment config, container images, or an external plugin cannot replace the shell scripts inside `snapshotOutboundFileSources` and `syncOutDirectoryMapping` without carrying a separate Daytona provider fork.

Two Daytona outbound sync paths select the bounded sandbox-user streaming fallback only when the failed sandbox command output contains `File size limit exceeded`:

- `snapshotOutboundFileSources`: snapshot `cp -- "$_pc_real" <snapshot>` under the outbound symlink-escape guard (`exit 43`)
- `syncOutDirectoryMapping`: `syncOut tar` archive creation (`script(remoteTar)`)

That message came from the shell, not from `cp` or `tar`: `dash` prints `File size limit exceeded` when a child dies of `SIGXFSZ`, whereas GNU `bash` invoked as `sh` (POSIX mode, as in Nix and several Linux distros) exits `153` silently. Without the marker, both paths failed closed instead of falling back to bounded streaming (16/20 cases in `file-sync-capacity.test.ts` on `test-full-4crmg`).

`fileSizeLimitReport` and `reportingFileSizeLimit` inspect the child exit status inside the sandbox shell (`[ "$_pc_status" -gt 128 ]` and `kill -l "$_pc_status"` matching `XFSZ|SIGXFSZ`) and emit `File size limit exceeded` on stderr while preserving the exit status. Plain exit codes (`<= 128`, including `25`), non-`SIGXFSZ` signals (such as `SIGKILL` / `137`), symlink escapes (`42`), replaced sources (`44`), non-regular files (`45`), permission errors, and transport failures continue to fail closed.

`file-sync-capacity.test.ts` replaces the temporary `c6ebdb8b` `exec bash` test wrapper with a `sh -> bash` symlink (bash-as-`sh`, POSIX mode) in a minimal isolated `LC_ALL`/`PATH` environment so the regression tests the silent shell directly without inherited runner hooks overriding `PATH`, clears inherited setgid bits on the test fixture's temp root so group-sticky `/tmp` directories do not trip the special-mode guard on non-special-mode cases, and adds fail-closed regression cases for exit `25` and `SIGKILL` on both file and directory sync paths with explicit shim resolution and invocation assertions.

## Footprint (`upstream-pr`)

| File | Kind | Why it stays |
| --- | --- | --- |
| `packages/plugins/sandbox-providers/daytona/src/file-sync.ts` | upstream | Adds `fileSizeLimitReport` and `reportingFileSizeLimit` and wires them into `snapshotOutboundFileSources` (`cp`) and `syncOutDirectoryMapping` (`syncOut tar`) |
| `packages/plugins/sandbox-providers/daytona/src/file-sync-capacity.test.ts` | upstream test | Pins bash-as-`sh` in an isolated `LC_ALL`/`PATH` `sandboxEnvironment`, clears inherited setgid on fixture temp root, and adds non-`SIGXFSZ` fail-closed tests asserting shim selection and invocation |

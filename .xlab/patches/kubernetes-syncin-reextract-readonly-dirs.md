# Kubernetes directory syncIn re-extracts over read-only directories

- Branch: `APP-4283-native-session-recovery-syncin-fails-tar-scripts-new-secret-sh-cannot-open-file-exists-builder-recovery-loop`
- Upstream status: Not yet offered. Generic provider bug fix; to be offered upstream after merge
- Disposition: upstream-pr

GNU tar restores each archived directory's mode, so a skill tree with a read-only `scripts/` (0555) lands read-only on the first `syncIn`. A second `syncIn` of the same directory into the same sandbox (native-session recovery) then failed: tar opens each file with `O_EXCL`, recovers from `EEXIST` by unlinking the old file, and a non-root pod user cannot unlink inside a 0555 directory. Every retry reported `tar: scripts/new-secret.sh: Cannot open: File exists` (exit 43), and the Builder ran in a recovery loop (APP-4283).

Before extracting, the directory-mapping script restores owner-write on existing directories under the pinned target fd (`find` does not follow symlinks; best effort). The extract then replaces files and re-applies the archived modes. The Daytona provider already reopens read-only directories in the same way before its repair extract.

## Footprint

| File | Upstream? | What it carries |
| --- | --- | --- |
| `packages/plugins/sandbox-providers/kubernetes/src/file-sync.ts` | yes | One `find … -exec chmod u+w` line before the `tar -xf` in `syncInDirectoryMapping`, plus comments |
| `packages/plugins/sandbox-providers/kubernetes/test/unit/file-sync.test.ts` | yes (upstream test) | One added regression case; no existing assertion changed |

**Removal:** offer upstream. Set `drop-on-upstream` once upstream's directory syncIn handles read-only trees.

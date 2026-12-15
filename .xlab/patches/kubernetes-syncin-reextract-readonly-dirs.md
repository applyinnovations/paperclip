# Kubernetes directory syncIn re-extracts over read-only directories

- Branch: `APP-4283-native-session-recovery-syncin-fails-tar-scripts-new-secret-sh-cannot-open-file-exists-builder-recovery-loop` ([#335](https://github.com/applyinnovations/paperclip/pull/335), integrated via [#353](https://github.com/applyinnovations/paperclip/pull/353)); `fix/APP-4283-confine-readonly-dir-restore`
- Upstream status: Not yet offered. Generic provider bug fix; to be offered upstream after merge
- Disposition: keep-minimal

GNU tar restores each archived directory's mode, so a skill tree with a read-only `scripts/` (0555) lands read-only on the first `syncIn`. A second `syncIn` of the same directory into the same sandbox (native-session recovery) then failed: tar opens each file with `O_EXCL`, recovers from `EEXIST` by unlinking the old file, and a non-root pod user cannot unlink inside a 0555 directory. Every retry reported `tar: scripts/new-secret.sh: Cannot open: File exists` (exit 43), and the Builder ran in a recovery loop (APP-4283).

The extract step now records every existing directory under the pinned target fd that lacks owner-write, with its original mode (`find` does not follow symlinks), and widens each recorded directory through `_pc_chmod_confined`. That helper validates every ancestor and final path component is a real non-symlink directory, pins the directory on fd 8 inside a subshell, re-canonicalizes both fd 9 and fd 8 to confirm exact confinement under the pinned target (and `_pc_root` when set), and runs `chmod` on `/proc/self/fd/8` (or `/proc/self/fd/9` for the target root). It then extracts verbosely. On success it restores via `_pc_chmod_confined` the original mode of every widened directory the archive did not carry (the target root, excluded paths and sandbox-only directories); tar has already re-applied the archived mode to the rest. On failure it restores via `_pc_chmod_confined` every widened directory that remains a safely confined directory (skipping any directory whose final entry or ancestor was replaced by a symlink or non-directory), then exits 43 as before. Without read-only directories the behaviour is the same as the plain extract. Works with GNU and BusyBox `sh`/`tar`/`find`/`stat`.

## Where it lives

| File | Upstream? | What it carries |
| --- | --- | --- |
| `packages/plugins/sandbox-providers/kubernetes/src/file-sync-readonly-dirs.ts` | no (new file) | `extractOverReadOnlyDirsScript()`: confined widening/restoration extract step |
| `packages/plugins/sandbox-providers/kubernetes/test/unit/file-sync-readonly-dirs.test.ts` | no (new file) | Repeated-sync regression, read-only excluded/sandbox-only/root dirs left untouched, archived mode change applied, modes restored on extract failure, and symlink-replacement confinement (final entry, ancestor component, pre-existing outside symlink) |
| `packages/plugins/sandbox-providers/kubernetes/src/file-sync.ts` | yes | One appended import line, and the `head -c … \| tar -xf -` line in `syncInDirectoryMapping` replaced by `...extractOverReadOnlyDirsScript(archiveBytes)` |

## Why keep-minimal and not a seam

It is already a seam: the logic and its tests are in new files, and upstream code changes by one import and one swapped script line. The line has to be swapped rather than a call appended, because restoring the modes of directories the archive did not carry needs the list of names tar actually wrote, and only the extract command itself can report that (`tar -xf - -v`). Doing it outside the extract would need a second pass over the archive, a full copy of it in the pod, or a separate name list sent ahead of the archive on stdin, which means changing the shared upstream `streamFileToPodStdin`. All of these are larger upstream edits than this one line.

**Removal:** offer upstream as is. Set `drop-on-upstream` once upstream's directory syncIn handles read-only trees.

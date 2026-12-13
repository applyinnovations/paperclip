/**
 * Directory syncIn extract step that tolerates read-only directories left by an
 * earlier syncIn into the same sandbox (native-session recovery re-syncs the
 * same skill/runtime trees).
 *
 * GNU tar restores each archived directory's mode, so a read-only source dir
 * (e.g. a skill's `scripts/` at 0555) lands read-only. A re-extract over it opens
 * each file with O_EXCL and recovers from EEXIST by unlinking the old file, which
 * a non-root pod user cannot do inside a 0555 dir: the extract fails with
 * "Cannot open: File exists" (exit 43) on every retry.
 *
 * The returned script lines replace the plain `head -c N | tar -xf -` extract
 * step and expect the target directory pinned at fd 9 (`/proc/self/fd/9`):
 *
 *   1. record every existing directory under the pin that lacks owner-write,
 *      with its original mode (`find` does not follow symlinks);
 *   2. grant owner-write on those directories, best effort;
 *   3. extract verbosely, capturing the names tar wrote;
 *   4. on success, restore the original mode of every widened directory the
 *      archive did NOT carry (the target root, excluded paths, target-only
 *      dirs): tar has already re-applied the archived mode to the others;
 *   5. on failure, restore every widened directory's original mode, then fail
 *      with tar's exit 43 as before.
 *
 * Without read-only directories the behaviour is identical to the plain
 * extract. Kept outside `file-sync.ts` so `syncInDirectoryMapping` changes by
 * one call.
 */
export function extractOverReadOnlyDirsScript(archiveBytes: number): string[] {
  const pin = "/proc/self/fd/9/";
  // Iterate the recorded `<mode> <path>` lines; `$_pc_m`/`$_pc_d` hold the
  // mode and path. Only paths under the pin are acted on.
  const eachWidened = (body: string) =>
    [
      `while IFS= read -r _pc_l; do`,
      `  [ -n "$_pc_l" ] || continue;`,
      `  _pc_m=\${_pc_l%% *}; _pc_d=\${_pc_l#* };`,
      `  case "$_pc_d" in ${pin}*) : ;; *) continue ;; esac;`,
      `  ${body}`,
      `done <<_PC_RO_EOF`,
      `$_pc_ro`,
      `_PC_RO_EOF`,
    ];
  return [
    `_pc_ro=$(find ${pin} -type d ! -perm -u+w -exec stat -c '%a %n' {} + 2>/dev/null; :);`,
    `_pc_nl=$(printf '\\nx'); _pc_nl=\${_pc_nl%x};`,
    ...eachWidened(`chmod u+w "$_pc_d" 2>/dev/null || :;`),
    // `-v` after `-f -` keeps the extract shape; names go to stdout (captured).
    `if _pc_x=$(head -c ${archiveBytes} | tar -xf - -v -C /proc/self/fd/9); then`,
    `  _pc_x="$_pc_nl$_pc_x$_pc_nl";`,
    ...eachWidened(
      [
        `_pc_r=\${_pc_d#${pin}}; _pc_r=\${_pc_r%/};`,
        `if [ -n "$_pc_r" ]; then case "$_pc_x" in`,
        `  *"$_pc_nl$_pc_r/$_pc_nl"* | *"$_pc_nl$_pc_r$_pc_nl"* | *"$_pc_nl./$_pc_r/$_pc_nl"* | *"$_pc_nl./$_pc_r$_pc_nl"*) continue ;;`,
        `esac; fi;`,
        `chmod "$_pc_m" "$_pc_d" 2>/dev/null || :;`,
      ].join("\n"),
    ),
    `else`,
    ...eachWidened(`chmod "$_pc_m" "$_pc_d" 2>/dev/null || :;`),
    `  echo "extract failed" >&2; exit 43;`,
    `fi;`,
  ];
}

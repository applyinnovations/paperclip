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
 *   2. grant owner-write on each recorded directory through a confined helper
 *      that checks every path component is a real non-symlink directory, pins
 *      the directory on fd 8, re-canonicalizes both fd 9 and fd 8 to confirm
 *      exact confinement under the pinned target (and `_pc_root` when set),
 *      and runs `chmod` on `/proc/self/fd/8`;
 *   3. extract verbosely, capturing the names tar wrote;
 *   4. on success, restore via the same confined helper the original mode of
 *      every widened directory the archive did NOT carry (the target root,
 *      excluded paths, target-only dirs): tar has already re-applied the
 *      archived mode to the others;
 *   5. on failure, restore via the same confined helper every widened
 *      directory's original mode (skipping any entry whose final path or
 *      ancestor was replaced by a symlink or non-directory), then fail with
 *      tar's exit 43 as before.
 *
 * Without read-only directories the behaviour is identical to the plain
 * extract. Kept outside `file-sync.ts` so `syncInDirectoryMapping` changes by
 * one call.
 */
export function extractOverReadOnlyDirsScript(archiveBytes: number): string[] {
  const pin = "/proc/self/fd/9/";
  // Iterate the recorded `<mode> <path>` lines; `$_pc_m`/`$_pc_r` hold the
  // validated octal mode and normalized path relative to the pinned target fd
  // (`""` for the target root itself).
  const eachWidened = (body: string) =>
    [
      `while IFS= read -r _pc_l; do`,
      `  [ -n "$_pc_l" ] || continue;`,
      `  _pc_m=\${_pc_l%% *}; _pc_d=\${_pc_l#* };`,
      `  case "$_pc_m" in [0-7]|[0-7][0-7]|[0-7][0-7][0-7]|[0-7][0-7][0-7][0-7]) : ;; *) continue ;; esac;`,
      `  case "$_pc_d" in ${pin}*) : ;; *) continue ;; esac;`,
      `  _pc_r=\${_pc_d#${pin}};`,
      `  while :; do case "$_pc_r" in /*) _pc_r=\${_pc_r#/} ;; *) break ;; esac; done;`,
      `  while :; do case "$_pc_r" in */) _pc_r=\${_pc_r%/} ;; *) break ;; esac; done;`,
      `  ${body}`,
      `done <<_PC_RO_EOF`,
      `$_pc_ro`,
      `_PC_RO_EOF`,
    ];
  return [
    // Ensure `_pc_resolve` is defined even when this helper runs standalone.
    `if ! command -v _pc_resolve >/dev/null 2>&1; then`,
    `  if command -v realpath >/dev/null 2>&1; then _pc_resolve() { realpath -- "$1"; };`,
    `  elif command -v readlink >/dev/null 2>&1; then _pc_resolve() { readlink -f -- "$1"; };`,
    `  else echo "no path canonicalizer available" >&2; exit 40; fi;`,
    `fi;`,
    // Apply `chmod "$1"` only to a real, symlink-free directory confined under
    // the pinned target fd 9 (and `_pc_root` when set). Subdirectories walk
    // every ancestor and final component for `-L`/`-d`, then pin fd 8 in a
    // subshell (so open errors never abort POSIX `sh` and fd 8 always closes),
    // re-canonicalize fd 9 + fd 8, verify exact `<pin_real>/<rel>` equality,
    // and chmod `/proc/self/fd/8` directly on the verified inode.
    `_pc_chmod_confined() {`,
    `  _pc_cm=$1; _pc_cr=$2;`,
    `  if [ -z "$_pc_cr" ]; then`,
    `    _pc_pin_now=$(_pc_resolve /proc/self/fd/9 </dev/null 2>/dev/null) || return 1;`,
    `    if [ -n "\${_pc_root:-}" ]; then case "$_pc_pin_now/" in "$_pc_root"/*) : ;; *) return 1 ;; esac; fi;`,
    `    [ -d /proc/self/fd/9 ] || return 1;`,
    `    chmod "$_pc_cm" /proc/self/fd/9 </dev/null 2>/dev/null || :;`,
    `    return 0;`,
    `  fi;`,
    `  _pc_rem=$_pc_cr; _pc_cur=/proc/self/fd/9;`,
    `  while [ -n "$_pc_rem" ]; do`,
    `    case "$_pc_rem" in`,
    `      */*) _pc_seg=\${_pc_rem%%/*}; _pc_rem=\${_pc_rem#*/} ;;`,
    `      *) _pc_seg=$_pc_rem; _pc_rem="" ;;`,
    `    esac;`,
    `    case "$_pc_seg" in ""|"."|"..") return 1 ;; esac;`,
    `    _pc_cur="$_pc_cur/$_pc_seg";`,
    `    [ ! -L "$_pc_cur" ] && [ -d "$_pc_cur" ] || return 1;`,
    `  done;`,
    `  (`,
    `    _pc_pin_now=$(_pc_resolve /proc/self/fd/9 </dev/null 2>/dev/null) || exit 1;`,
    `    if [ -n "\${_pc_root:-}" ]; then case "$_pc_pin_now/" in "$_pc_root"/*) : ;; *) exit 1 ;; esac; fi;`,
    `    [ -d /proc/self/fd/8 ] || exit 1;`,
    `    _pc_sub_now=$(_pc_resolve /proc/self/fd/8 </dev/null 2>/dev/null) || exit 1;`,
    `    [ "$_pc_sub_now" = "\${_pc_pin_now%/}/$_pc_cr" ] || exit 1;`,
    `    chmod "$_pc_cm" /proc/self/fd/8 </dev/null 2>/dev/null || :;`,
    `  ) 2>/dev/null 8<"$_pc_cur" || :;`,
    `};`,
    `_pc_ro=$(find ${pin} -type d ! -perm -u+w -exec stat -c '%a %n' {} + 2>/dev/null; :);`,
    `_pc_nl=$(printf '\\nx'); _pc_nl=\${_pc_nl%x};`,
    ...eachWidened(`_pc_chmod_confined u+w "$_pc_r" || :;`),
    // `-v` after `-f -` keeps the extract shape; names go to stdout (captured).
    `if _pc_x=$(head -c ${archiveBytes} | tar -xf - -v -C /proc/self/fd/9); then`,
    `  _pc_x="$_pc_nl$_pc_x$_pc_nl";`,
    ...eachWidened(
      [
        `if [ -n "$_pc_r" ]; then case "$_pc_x" in`,
        `  *"$_pc_nl$_pc_r/$_pc_nl"* | *"$_pc_nl$_pc_r$_pc_nl"* | *"$_pc_nl./$_pc_r/$_pc_nl"* | *"$_pc_nl./$_pc_r$_pc_nl"*) continue ;;`,
        `esac; fi;`,
        `_pc_chmod_confined "$_pc_m" "$_pc_r" || :;`,
      ].join("\n"),
    ),
    `else`,
    ...eachWidened(`_pc_chmod_confined "$_pc_m" "$_pc_r" || :;`),
    `  echo "extract failed" >&2; exit 43;`,
    `fi;`,
  ];
}

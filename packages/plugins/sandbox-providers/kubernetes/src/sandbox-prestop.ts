/**
 * Keeps a Sandbox pod's workspace exportable when the pod is deleted mid-run
 * (scheduler preemption, eviction, the controller's `shutdownTime`).
 *
 * The workspace is an `emptyDir`; the host copies it back after the agent
 * exits (`restoreWorkspace`: git bundle export, file read-back). Without a
 * hook, SIGTERM reaches the `sleep infinity` keeper at once, the container
 * stops, and the host's export finds no container: unpushed work is lost.
 *
 * The `preStop` hook runs before the kubelet sends SIGTERM:
 *
 * 1. With no run in progress (only the keeper is running) it returns at once,
 *    so an idle or released pod terminates as fast as before.
 * 2. Otherwise it sends SIGTERM to every process except PID 1 (tini), the
 *    keeper and itself, and SIGKILL to the ones still alive after
 *    `PRESTOP_KILL_AFTER_SEC`. The agent's exec ends, the host sees the run
 *    end and starts its usual export while the container is still alive.
 * 3. It then holds the container until the grace period ends. Releasing the
 *    lease cuts the grace period short (`SANDBOX_RELEASE_GRACE_SEC`), so the
 *    pod goes as soon as the host has its workspace back.
 *
 * Only processes alive when the hook starts are signalled, so the host's
 * export commands (later execs) are never killed. Execs carry PPid 0 in the
 * container's PID namespace and orphans are reparented to tini, so the keeper
 * is told apart as tini's oldest child. The keeper's own descendants are
 * spared too: pods started before the keeper command used `exec` run
 * `sh -c "sleep infinity"`, and some shells (dash on Ubuntu 22.04) keep the
 * shell and fork `sleep`. Killing that `sleep` ends the shell, then tini and
 * the container, before the host can export. Orphans of the run are tini's
 * children, never the keeper's, so sparing the keeper's tree spares no run
 * process.
 *
 * `PROC_ROOT`, `KILL` and `PRESTOP_NO_HOLD` exist for tests; the pod never
 * sets them.
 */
export const PRESTOP_KILL_AFTER_SEC = 10;

/**
 * The Sandbox container's keeper, run as `tini -- /bin/sh -c <this>`. `exec`
 * replaces the shell, so the keeper is a single `sleep` process whatever the
 * image's `/bin/sh` is.
 */
export const SANDBOX_KEEPER_COMMAND = "exec sleep infinity";

/** Grace period the plugin sets when releasing a lease whose pod may be held. */
export const SANDBOX_RELEASE_GRACE_SEC = 1;

export const SANDBOX_PRESTOP_SCRIPT = `
proc="\${PROC_ROOT:-/proc}"
kill_cmd="\${KILL:-kill}"
self=$$
keeper=""
procs=""
for dir in "$proc"/[0-9]*; do
  pid=\${dir##*/}
  ppid=""
  while read -r key value _; do
    if [ "$key" = "PPid:" ]; then ppid=$value; break; fi
  done 2>/dev/null < "$dir/status" || continue
  procs="$procs $pid:$ppid"
  if [ "$ppid" = 1 ] && { [ -z "$keeper" ] || [ "$pid" -lt "$keeper" ]; }; then keeper=$pid; fi
done
keep=" 1 $self "
[ -z "$keeper" ] || keep="$keep$keeper "
changed=1
while [ "$changed" = 1 ]; do
  changed=0
  for entry in $procs; do
    pid=\${entry%%:*}
    ppid=\${entry#*:}
    case "$keep" in *" $pid "*) continue ;; esac
    [ "$ppid" != 1 ] || continue
    case "$keep" in *" $ppid "*) keep="$keep$pid "; changed=1 ;; esac
  done
done
work=""
for entry in $procs; do
  pid=\${entry%%:*}
  case "$keep" in *" $pid "*) continue ;; esac
  work="$work $pid"
done
[ -n "$work" ] || exit 0
echo "paperclip: sandbox pod terminating; stopping the run so the host can export its workspace" >&2
$kill_cmd -TERM $work 2>/dev/null
waited=0
while [ "$waited" -lt ${PRESTOP_KILL_AFTER_SEC} ]; do
  alive=""
  for pid in $work; do [ -d "$proc/$pid" ] && alive="$alive $pid"; done
  [ -n "$alive" ] || break
  sleep 1
  waited=$((waited + 1))
done
alive=""
for pid in $work; do [ -d "$proc/$pid" ] && alive="$alive $pid"; done
[ -z "$alive" ] || $kill_cmd -KILL $alive 2>/dev/null
[ -n "\${PRESTOP_NO_HOLD:-}" ] && exit 0
while :; do sleep 3600; done
`.trim();

/** Default `terminationGracePeriodSeconds` for Sandbox pods. */
export const DEFAULT_POD_TERMINATION_GRACE_SEC = 300;

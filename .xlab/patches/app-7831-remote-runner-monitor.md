# Bound remote runner supervision inside each sandbox exec

- Branch: APP-7831-long-poll-paperclip-runner-monitor-inside-the-sandbox-instead-of-exec-polling-every-1-s ([#506](https://github.com/applyinnovations/paperclip/pull/506))
- Upstream status: Not yet offered. Generic native runner optimization.
- Disposition: upstream-pr
- Review-by: 2027-03-15
- Why-not-Layer-0: The native session launcher owns the process check, exit proof and retry deadline. Providers cannot safely delay arbitrary shell requests or change the controller timeout. Existing patches for pod leases and callback traffic do not own this loop.

APP-7831 reduces Kubernetes audit traffic by running the existing identity and
process verifier locally between execs. The monitor checks before and after
each of 22 short sleeps. Only a verified live process finishes the window
with zero. The launcher still requires code 45 to collect exit diagnostics.

A full window gets 25 seconds. If a retry has less time left, the probe uses
the original single check within the remaining recovery budget. Keep recovery
and signal commands one-shot. Drop this patch when upstream provides equivalent
bounded supervision with prompt exit and identity failure reporting.

## Footprint

| File | Kind | What |
| --- | --- | --- |
| `server/src/services/native-runtime/native-session-executor.test.ts` | upstream | "uses longer identity read and supervision probe timeouts for slow ssh targets ..." expects the 25 s sandbox monitor window instead of upstream's 10 s single check, under a `// Fork (app-7831-remote-runner-monitor):` comment (checkpoint `1aadbd1962a8`) |

In the affected executor suite, the hot-restart fixtures use the real host
clock rate from PATH when a non-root Nix shell lacks a system getconf. This
keeps the actual process start check in the local gate without changing
production command lookup.

At checkpoint `1aadbd1962a8`, the remote listener shutdown case uses a
dedicated session ID. A partial runner root from earlier cases otherwise
triggers the durable identity check before the listener closes. The test
still requires restart detachment and verifies that execution never starts.

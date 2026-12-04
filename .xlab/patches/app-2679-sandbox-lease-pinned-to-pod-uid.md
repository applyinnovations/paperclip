# Sandbox leases are pinned to their pod UID; a lost or replaced pod is never exec'd into again

- Branch: `APP-2679-sandbox-pod-lost-mid-run`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: `upstream-pr` — nothing here is xlab-specific: any install on the agent-sandbox controller sees a deleted pod recreated under the same name. The logic sits in a new file (`pod-identity.ts`); `plugin.ts` and `lease-lifecycle.ts` only call it, and the lease metadata gains one optional field (`podUid`)

The agent-sandbox controller recreates a Sandbox's pod under the same name when it is deleted (preemption, eviction, `shutdownTime`). The new pod is empty, but the plugin addressed pods by name only, so a lease kept exec'ing into it and resume accepted it as the original sandbox (APP-2679). `acquireLease` now records the pod's UID; `resumeLease` refuses a pod with another UID; `execute` and native file sync check the UID on a lease's first use in a worker and, after an exec that fails without a command exit code, check whether the pod is gone, replaced or terminating. A confirmed loss is remembered per lease and every later command fails fast with `[paperclip:sandbox_lost]` in stderr and `metadata.sandboxLost`, so the host can classify it apart from a failing command. Leases recorded before UIDs were still get the gone/terminating check

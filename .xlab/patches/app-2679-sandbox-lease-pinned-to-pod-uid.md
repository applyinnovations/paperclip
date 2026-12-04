# Sandbox leases are pinned to their pod UID; a lost or replaced pod is never exec'd into again

- Branch: `APP-2679-sandbox-pod-lost-mid-run`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: `upstream-pr` — nothing here is xlab-specific: any install on the agent-sandbox controller sees a deleted pod recreated under the same name. The logic sits in a new file (`pod-identity.ts`); `plugin.ts` and `lease-lifecycle.ts` only call it, and the lease metadata gains one optional field (`podUid`)

The agent-sandbox controller recreates a Sandbox's pod under the same name when it is deleted (preemption, eviction, `shutdownTime`). The new pod is empty, but the plugin addressed pods by name only, so a lease kept exec'ing into it and resume accepted it as the original sandbox (APP-2679). `acquireLease` now records the pod's UID; `resumeLease` refuses a pod with another UID; `execute` and native file sync check the UID on a lease's first use in a worker and, after an exec that fails without a command exit code, check whether the pod is gone, replaced or terminating. A confirmed loss is remembered per lease and every later command fails fast with `[paperclip:sandbox_lost]` in stderr and `metadata.sandboxLost`, so the host can classify it apart from a failing command. Leases recorded before UIDs were still get the gone/terminating check

Follow-up (APP-1691): a lost sandbox names its cause and the host stops treating it as transient. When the pod is gone, the reason now says why: `Sandbox pod <name> no longer exists (Sandbox expired at <shutdownTime>)`, or `(Sandbox expired or was deleted)`. The plugin reads the Sandbox's live `spec.shutdownTime` first, then falls back to the `shutdownTime` the lease recorded at acquire, unless the lease renews its deadline. The new file `sandbox-gone.ts` holds this logic. An exec refused with HTTP 404 also counts as gone when the confirming pod read fails. On the host, `packages/adapter-utils/src/sandbox-lost.ts` recognises the same `[paperclip:sandbox_lost]` marker:
- `requireSuccessfulResult` reports "failed: the sandbox is gone" instead of "timed out after <budget>";
- workspace restore does not retry;
- the callback bridge worker stops polling instead of retrying until the process exits.

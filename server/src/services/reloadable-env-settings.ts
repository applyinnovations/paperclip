/**
 * What PAPERCLIP_RELOADABLE_ENV_DIR may set, and what runs when it changes.
 *
 * A key belongs here only when a change applies completely without a restart:
 *  - read on each use from `process.env`:
 *    `PAPERCLIP_IDLE_AFTER_RESULT_SEC` (resolved per run by the adapter) and
 *    `PAPERCLIP_HIDDEN_SETTINGS` (its cache is keyed on the raw value);
 *  - re-applied by a consumer: the execution-policy keys (the bootstrap runs
 *    again) and the workspace retention keys (each sweep reads them at its
 *    start; the workers are woken so a new value takes effect promptly).
 * A key that would only partly apply stays restart-only.
 *
 * The server's startup calls the three functions at the end of this file;
 * everything else about the directory lives here and in `reloadable-env.ts`.
 */
import type { Db } from "@paperclipai/db";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { IDLE_AFTER_RESULT_SEC_ENV } from "@paperclipai/adapter-utils/sandbox-idle-after-result";
import { WORKSPACE_RETENTION_ENV_KEYS } from "../workspace-retention-config.js";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { bootstrapExecutionPolicyFromEnv, parseExecutionPolicyBootstrapEnv } from "./execution-policy-bootstrap.js";
import { instanceSettingsService } from "./instance-settings.js";
import {
  createReloadableEnvFromEnv,
  RELOADABLE_ENV_SOURCE,
  sha256OfReloadableEnv,
  type ReloadableEnv,
  type ReloadableEnvChange,
  type ReloadableEnvConsumer,
  type ReloadableEnvValues,
} from "./reloadable-env.js";
import { HIDDEN_SETTINGS_ENV_KEY } from "./settings-visibility.js";

/**
 * Execution-policy keys that may change while the server runs (PAPERCLIP_RELOADABLE_ENV_DIR):
 * a change re-runs the bootstrap, so leases made after it use the new values
 * and running sandboxes keep theirs, as after a restart.
 * `PAPERCLIP_EXECUTION_MODE` is not one of them: switching the mode is a
 * once-per-instance decision checked against the managed-config document at
 * startup. `PAPERCLIP_ADAPTERS` also stays restart-only (the adapter picker
 * is reconciled from it at startup).
 */
export const EXECUTION_POLICY_RELOADABLE_ENV_KEYS = [
  "PAPERCLIP_EXECUTION_ALLOWED_SANDBOX_PROVIDERS",
  "PAPERCLIP_K8S_IN_CLUSTER",
  "PAPERCLIP_K8S_BACKEND",
  "PAPERCLIP_K8S_EGRESS_MODE",
  "PAPERCLIP_K8S_RUNTIME_CLASS_NAME",
  "PAPERCLIP_K8S_NAMESPACE_PREFIX",
  "PAPERCLIP_K8S_IMAGE_REGISTRY",
  "PAPERCLIP_K8S_DEFAULT_RESOURCES",
  "PAPERCLIP_K8S_RPC_TIMEOUT_MS",
  "PAPERCLIP_K8S_ADAPTER_TYPE",
  "PAPERCLIP_K8S_EGRESS_ALLOW_FQDNS",
  "PAPERCLIP_K8S_EGRESS_ALLOW_CIDRS",
] as const;

export const RELOADABLE_ENV_KEYS: readonly string[] = [
  ...EXECUTION_POLICY_RELOADABLE_ENV_KEYS,
  IDLE_AFTER_RESULT_SEC_ENV,
  HIDDEN_SETTINGS_ENV_KEY,
  ...WORKSPACE_RETENTION_ENV_KEYS,
];

export const RELOADABLE_ENV_ACTIVITY_ACTION = "instance.reloadable_env.applied";

/**
 * Re-runs the execution-policy bootstrap. A value the parser rejects is never
 * applied. When the bootstrap fails (a company whose environment cannot be
 * updated, the database unreachable), the error reaches the reloadable env,
 * which keeps the change pending and retries it; the server keeps running
 * (refusing to start is for startup only).
 */
export function executionPolicyReloadConsumer(db: Db, env: NodeJS.ProcessEnv = process.env): ReloadableEnvConsumer {
  return {
    name: "execution policy",
    keys: EXECUTION_POLICY_RELOADABLE_ENV_KEYS,
    validate: (candidate) => {
      parseExecutionPolicyBootstrapEnv(candidate);
    },
    apply: async () => {
      const result = await bootstrapExecutionPolicyFromEnv(db, env);
      if (!result) {
        logger.info("execution-policy keys changed, but PAPERCLIP_EXECUTION_MODE does not force Kubernetes; nothing to apply");
      }
    },
  };
}

/** Wakes the scheduled workers that read the workspace retention settings. */
export function workspaceRetentionReloadConsumer(wake: () => void): ReloadableEnvConsumer {
  return { name: "workspace retention", keys: WORKSPACE_RETENTION_ENV_KEYS, apply: wake };
}

/** Records one activity event per applied change, in every company (the settings are instance-wide). */
export function recordReloadableEnvActivity(db: Db, dir: string) {
  return async (changes: readonly ReloadableEnvChange[], values: ReloadableEnvValues) => {
    const companyIds = await instanceSettingsService(db).listCompanyIds();
    const details = {
      source: RELOADABLE_ENV_SOURCE,
      dir,
      sha256: sha256OfReloadableEnv(values),
      changes: changes.map(({ key, previous, value }) => ({ key, previous: previous ?? null, value: value ?? null })),
    };
    await Promise.all(companyIds.map((companyId) => logActivity(db, {
      companyId,
      actorType: "system",
      actorId: RELOADABLE_ENV_SOURCE,
      action: RELOADABLE_ENV_ACTIVITY_ACTION,
      entityType: "instance",
      entityId: RELOADABLE_ENV_SOURCE,
      details,
    })));
  };
}

/** How long a change a consumer failed to apply waits before it is retried. */
export const RELOADABLE_ENV_RETRY_MS = 30_000;

type DeliveryWork = ReturnType<typeof createDeliveryWorkCoordinator>;

/**
 * Startup, before the configuration is read: the directory's values are
 * written into `process.env`. Throws when the directory is rejected. Null
 * when PAPERCLIP_RELOADABLE_ENV_DIR is unset.
 */
export function loadReloadableEnvAtStartup(env: NodeJS.ProcessEnv = process.env): ReloadableEnv | null {
  const reloadableEnv = createReloadableEnvFromEnv(env, { allowedKeys: RELOADABLE_ENV_KEYS });
  reloadableEnv?.loadAtStartup();
  return reloadableEnv;
}

/** Startup, once the reaper workers exist: wake them when a retention key changes. */
export function registerWorkspaceRetentionReload(
  reloadableEnv: ReloadableEnv | null,
  workers: ReadonlyArray<{ wake: () => void }>,
): void {
  reloadableEnv?.register(workspaceRetentionReloadConsumer(() => {
    for (const worker of workers) worker.wake();
  }));
}

/**
 * Startup, last: register the execution-policy consumer and the activity
 * record, then apply what changed since startup and each later change. A
 * reload runs as delivery work: the watcher wakes it, and while a consumer
 * has not applied the current values it is retried every
 * `RELOADABLE_ENV_RETRY_MS` until it does. Nothing runs while nothing changes.
 */
export function startReloadableEnv(
  reloadableEnv: ReloadableEnv | null,
  deps: { db: Db; deliveryWork: DeliveryWork; env?: NodeJS.ProcessEnv; retryMs?: number },
) {
  if (!reloadableEnv) return null;
  reloadableEnv.register(executionPolicyReloadConsumer(deps.db, deps.env));
  reloadableEnv.onApplied(recordReloadableEnvActivity(deps.db, reloadableEnv.dir));
  const worker = deps.deliveryWork.register(DELIVERY_QUEUES.reloadableEnv, {
    retryMs: deps.retryMs ?? RELOADABLE_ENV_RETRY_MS,
    run: () => reloadableEnv.reload(),
    hasPending: async () => reloadableEnv.hasPendingWork(),
    onStop: () => reloadableEnv.close(),
  });
  reloadableEnv.watch(() => worker.wake());
  return worker;
}

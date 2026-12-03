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
 */
import type { Db } from "@paperclipai/db";
import { IDLE_AFTER_RESULT_SEC_ENV } from "@paperclipai/adapter-utils/sandbox-idle-after-result";
import { WORKSPACE_RETENTION_ENV_KEYS } from "../workspace-retention-config.js";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import {
  bootstrapExecutionPolicyFromEnv,
  EXECUTION_POLICY_RELOADABLE_ENV_KEYS,
  parseExecutionPolicyBootstrapEnv,
} from "./execution-policy-bootstrap.js";
import { instanceSettingsService } from "./instance-settings.js";
import {
  RELOADABLE_ENV_SOURCE,
  sha256OfReloadableEnv,
  type ReloadableEnvChange,
  type ReloadableEnvConsumer,
  type ReloadableEnvValues,
} from "./reloadable-env.js";
import { HIDDEN_SETTINGS_ENV_KEY } from "./settings-visibility.js";

export const RELOADABLE_ENV_KEYS: readonly string[] = [
  ...EXECUTION_POLICY_RELOADABLE_ENV_KEYS,
  IDLE_AFTER_RESULT_SEC_ENV,
  HIDDEN_SETTINGS_ENV_KEY,
  ...WORKSPACE_RETENTION_ENV_KEYS,
];

export const RELOADABLE_ENV_ACTIVITY_ACTION = "instance.reloadable_env.applied";

/**
 * Re-runs the execution-policy bootstrap. A value the parser rejects is never
 * applied; a company whose environment cannot be updated is logged, and the
 * server keeps running (refusing to start is for startup only).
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

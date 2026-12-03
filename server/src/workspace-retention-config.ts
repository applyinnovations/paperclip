import type { Config } from "./config.js";

function nonNegativeIntegerEnvFrom(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  const value = Number(raw);
  return raw && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/**
 * Workspace retention and expiration settings. The scheduled jobs that use
 * them read them again at the start of each sweep, so these keys may be set
 * through PAPERCLIP_RELOADABLE_ENV_DIR and change without a restart.
 */
export const WORKSPACE_RETENTION_ENV_KEYS = [
  "PAPERCLIP_GIT_CACHE_EXPIRATION_ENABLED",
  "PAPERCLIP_GIT_CACHE_EXPIRATION_DRY_RUN",
  "PAPERCLIP_GIT_BASE_EXPIRATION_ENABLED",
  "PAPERCLIP_ISOLATED_SOURCE_REHOME_ENABLED",
  "PAPERCLIP_ISOLATED_SOURCE_REHOME_DRY_RUN",
  "PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS",
  "PAPERCLIP_GIT_RESTORE_POINTS_ENABLED",
  "PAPERCLIP_GIT_RESTORE_POINT_RETENTION_DAYS",
  "PAPERCLIP_GIT_RESTORE_POINT_TERMINAL_DELAY_DAYS",
  "PAPERCLIP_GIT_RESTORE_POINT_IDLE_DAYS",
  "PAPERCLIP_TASK_DIRECTORY_RETENTION_ENABLED",
  "PAPERCLIP_TASK_DIRECTORY_RETENTION_DRY_RUN",
  "PAPERCLIP_TASK_DIRECTORY_ORPHAN_GRACE_DAYS",
] as const;

export type WorkspaceRetentionConfig = Pick<Config,
  | "gitCacheExpirationEnabled" | "gitBaseExpirationEnabled" | "gitCacheExpirationDryRun"
  | "isolatedSourceRehomeEnabled" | "isolatedSourceRehomeDryRun" | "workspaceReaperCooldownDays"
  | "gitRestorePointsEnabled" | "gitRestorePointRetentionDays" | "gitRestorePointTerminalDelayDays"
  | "gitRestorePointIdleDays" | "taskDirectoryRetentionEnabled" | "taskDirectoryRetentionDryRun"
  | "taskDirectoryOrphanGraceDays">;

export function readWorkspaceRetentionConfig(env: NodeJS.ProcessEnv = process.env): WorkspaceRetentionConfig {
  // The terminal-workspace reaper waits this many days after an issue tree
  // becomes terminal before it archives the workspace. A person can reopen the
  // work inside this window. A value of 0 disables the cooldown and restores
  // immediate reaping. A negative or non-numeric value falls back to the
  // default. The day granularity obeys the PAPERCLIP_DB_BACKUP_RETENTION_DAYS
  // precedent. The default is 1 day: regenerable files are compacted after a
  // few hours anyway, so a longer hold only keeps source checkouts of
  // delivered work, and a recurring task produces one workspace per run.
  const cooldownEnv = env.PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS?.trim();
  const cooldownRaw = Number(cooldownEnv);
  return {
    gitCacheExpirationEnabled: env.PAPERCLIP_GIT_CACHE_EXPIRATION_ENABLED === "true",
    gitBaseExpirationEnabled: env.PAPERCLIP_GIT_BASE_EXPIRATION_ENABLED === "true",
    gitCacheExpirationDryRun: env.PAPERCLIP_GIT_CACHE_EXPIRATION_DRY_RUN !== "false",
    isolatedSourceRehomeEnabled: env.PAPERCLIP_ISOLATED_SOURCE_REHOME_ENABLED === "true",
    isolatedSourceRehomeDryRun: env.PAPERCLIP_ISOLATED_SOURCE_REHOME_DRY_RUN === "true",
    workspaceReaperCooldownDays: cooldownEnv && Number.isFinite(cooldownRaw) && cooldownRaw >= 0 ? cooldownRaw : 1,
    gitRestorePointsEnabled: env.PAPERCLIP_GIT_RESTORE_POINTS_ENABLED === "true",
    gitRestorePointRetentionDays: Math.max(1, nonNegativeIntegerEnvFrom(env, "PAPERCLIP_GIT_RESTORE_POINT_RETENTION_DAYS", 90)),
    gitRestorePointTerminalDelayDays: nonNegativeIntegerEnvFrom(env, "PAPERCLIP_GIT_RESTORE_POINT_TERMINAL_DELAY_DAYS", 3),
    gitRestorePointIdleDays: nonNegativeIntegerEnvFrom(env, "PAPERCLIP_GIT_RESTORE_POINT_IDLE_DAYS", 7),
    taskDirectoryRetentionEnabled: env.PAPERCLIP_TASK_DIRECTORY_RETENTION_ENABLED === "true",
    taskDirectoryRetentionDryRun: env.PAPERCLIP_TASK_DIRECTORY_RETENTION_DRY_RUN !== "false",
    taskDirectoryOrphanGraceDays: Math.max(1, nonNegativeIntegerEnvFrom(env, "PAPERCLIP_TASK_DIRECTORY_ORPHAN_GRACE_DAYS", 7)),
  };
}

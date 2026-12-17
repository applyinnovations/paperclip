/**
 * Bounded in-memory bridge that exposes plugin-emitted metrics (`ctx.metrics.write`)
 * on the server's Prometheus `/metrics` endpoint.
 *
 * Design invariants:
 * - Metric names and label keys are strictly sanitized to valid Prometheus tokens.
 * - Every metric carries a `plugin_id` label and is prefixed with `paperclip_plugin_`
 *   unless it already starts with `paperclip_`.
 * - Bridge-owned and server-reserved metric families are strictly rejected so a
 *   plugin can never emit duplicate `# TYPE` declarations or corrupt `/metrics`.
 * - Each metric family has a single type (`gauge` or `counter`) across all plugins.
 * - Directive tags starting with `_` (such as `_type: "counter" | "gauge"` and
 *   `_sink: "prometheus"`) control storage without being exported as labels.
 * - Cardinality is bounded per plugin (`maxSeriesPerPlugin`) and gauges expire
 *   after `gaugeTtlMs` so transient labels never grow time-series counts unboundedly.
 * - Known plugin families with a fixed contract (`BOUNDED_PLUGIN_METRIC_SCHEMAS`)
 *   only keep their allowlisted label keys and reject unknown enum values, so
 *   dashboards can rely on strictly bounded label sets (no PR/issue/user IDs).
 */

export type PluginMetricKind = "gauge" | "counter";

export const BRIDGE_DROPPED_METRIC_NAME = "paperclip_plugin_metrics_dropped_total";

const DEFAULT_RESERVED_METRICS: ReadonlySet<string> = new Set([
  BRIDGE_DROPPED_METRIC_NAME,
  "paperclip_plugin_worker_resident_memory_bytes",
  "paperclip_sandbox_transfers_active",
  "paperclip_sandbox_transfers_queued",
  "paperclip_sandbox_transfers_limit",
  "paperclip_issues_by_phase",
  "paperclip_issues_oldest_open_age_seconds",
  "paperclip_issues_created_total",
  "paperclip_issues_completed_total",
  "paperclip_issues_open_by_assignee",
  "paperclip_issues_assignee_oldest_stale_seconds",
  "paperclip_runs_active",
  "paperclip_runs_total",
  "paperclip_agents",
  "paperclip_runs_oldest_queued_age_seconds",
  "paperclip_agent_max_concurrent_runs",
  "paperclip_agent_runs_queued",
  "paperclip_issues_blocked_by_attention",
  "paperclip_issues_open_age_seconds_quantile",
  "paperclip_attention_blocker_cards",
  "paperclip_attention_blocker_blocked_tasks_total",
  "paperclip_attention_blocker_suppressed_intermediates",
  "paperclip_attention_blocker_duplicate_roots",
  "paperclip_attention_blocker_metrics_snapshot_timestamp_seconds",
  "paperclip_attention_blocker_metrics_refresh_failures_total",
  "paperclip_pending_connection_interactions",
  "paperclip_pending_connection_interactions_newest_created_timestamp_seconds",
  "paperclip_connection_requests_suppressed_total",
  "paperclip_connection_interaction_metrics_snapshot_timestamp_seconds",
  "paperclip_connection_interaction_metrics_refresh_failures_total",
  "paperclip_delivery_e2e_duration_seconds_quantile",
  "paperclip_delivery_e2e_sample_count",
  "paperclip_delivery_e2e_verify_count",
  "paperclip_delivery_flow_efficiency_ratio",
  "paperclip_delivery_flow_active_seconds_sum",
  "paperclip_delivery_flow_wall_seconds_sum",
  "paperclip_delivery_flow_issues_count",
  "paperclip_delivery_board_wait_seconds_quantile",
  "paperclip_delivery_board_wait_decisions_count",
  "paperclip_delivery_metrics_snapshot_timestamp_seconds",
  "paperclip_delivery_metrics_refresh_failures_total",
  "paperclip_approvals_pending",
  "paperclip_approvals_oldest_waiting_seconds",
  "paperclip_approvals_decisions_total",
  "paperclip_approvals_wait_duration_seconds",
  "paperclip_approvals_wait_duration_seconds_bucket",
  "paperclip_approvals_wait_duration_seconds_sum",
  "paperclip_approvals_wait_duration_seconds_count",
  "paperclip_ai_owner_report_used_percent",
  "paperclip_ai_owner_report_observed_timestamp_seconds",
  "paperclip_ai_owner_report_reset_timestamp_seconds",
  "paperclip_ai_usage_plan_info",
  "paperclip_ai_usage_used_percent",
  "paperclip_ai_usage_remaining_amount",
  "paperclip_ai_usage_window_disabled",
  "paperclip_ai_usage_reset_timestamp_seconds",
  "paperclip_ai_usage_last_observed_timestamp_seconds",
  "paperclip_ai_usage_last_activity_timestamp_seconds",
  "paperclip_ai_usage_check_failures_total",
  "paperclip_ai_usage_check_failing",
  "paperclip_ai_usage_report_status",
  "paperclip_ai_usage_window_observed_timestamp_seconds",
  "paperclip_ai_usage_projected_used_percent_at_reset",
  "paperclip_ai_usage_projected_runout_timestamp_seconds",
  "nodejs_array_buffers_bytes",
]);

export interface BoundedPluginMetricSchema {
  kind: PluginMetricKind;
  /** Label keys retained on the series; any other tag is stripped. */
  labelKeys: readonly string[];
  /** Labels that must be present with one of the listed values. */
  enumLabels?: Readonly<Record<string, readonly string[]>>;
}

export const GITHUB_APPROVAL_GATE_PRS_METRIC = "paperclip_github_approval_gate_prs";

/** Open PRs tracked by the GitHub plugin approval gate, by gate state. */
export const GITHUB_APPROVAL_GATE_PR_STATES = [
  "ready_for_board",
  "dirty_conflict",
  "ci_pending_or_failed",
  "implementer_unknown",
  "awaiting_code_review",
  "approved_awaiting_merge",
] as const;

export const BOUNDED_PLUGIN_METRIC_SCHEMAS: Readonly<Record<string, BoundedPluginMetricSchema>> = {
  [GITHUB_APPROVAL_GATE_PRS_METRIC]: {
    kind: "gauge",
    labelKeys: ["company_id", "company", "state"],
    enumLabels: { state: GITHUB_APPROVAL_GATE_PR_STATES },
  },
};

export interface PluginMetricsBridgeOptions {
  /** Maximum distinct (metric, labels) series retained per plugin. Default 2000. */
  maxSeriesPerPlugin?: number;
  /** Gauge expiry window in ms when not refreshed. Default 15 minutes. */
  gaugeTtlMs?: number;
  /** Maximum labels per series (excluding `plugin_id`). Default 12. */
  maxLabelsPerSeries?: number;
  /** Maximum label value length in characters. Default 128. */
  maxLabelValueLength?: number;
  /** Additional server-owned metric names plugins may not emit. */
  reservedMetricNames?: Iterable<string>;
  /** Clock override for tests. */
  now?: () => number;
}

interface StoredSeries {
  metricName: string;
  kind: PluginMetricKind;
  labels: Record<string, string>;
  value: number;
  updatedAt: number;
}

const DEFAULT_MAX_SERIES_PER_PLUGIN = 2000;
const DEFAULT_GAUGE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_LABELS = 12;
const DEFAULT_MAX_LABEL_VALUE_LENGTH = 128;

export function sanitizeMetricName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let cleaned = trimmed.replace(/[^a-zA-Z0-9_:]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  if (!cleaned) return null;
  if (/^[0-9]/.test(cleaned)) cleaned = `_${cleaned}`;
  if (!cleaned.startsWith("paperclip_")) {
    cleaned = `paperclip_plugin_${cleaned}`;
  }
  return cleaned.slice(0, 128);
}

export function sanitizeLabelKey(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("_")) return null;
  let cleaned = trimmed.replace(/[^a-zA-Z0-9_]/g, "_");
  if (!cleaned || /^__/.test(cleaned)) return null;
  if (/^[0-9]/.test(cleaned)) cleaned = `l_${cleaned}`;
  if (cleaned === "plugin_id") return null;
  return cleaned.slice(0, 64);
}

function escapePrometheusLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function seriesFingerprint(metricName: string, labels: Record<string, string>): string {
  const keys = Object.keys(labels).sort();
  return `${metricName}\0${keys.map((k) => `${k}=${labels[k]}`).join("\0")}`;
}

export class PluginMetricsBridge {
  private readonly maxSeriesPerPlugin: number;
  private readonly gaugeTtlMs: number;
  private readonly maxLabelsPerSeries: number;
  private readonly maxLabelValueLength: number;
  private readonly now: () => number;
  private readonly reservedNames: Set<string>;
  private readonly plugins = new Map<string, Map<string, StoredSeries>>();
  private readonly familyKinds = new Map<string, PluginMetricKind>();
  private readonly droppedByPlugin = new Map<string, number>();

  constructor(options: PluginMetricsBridgeOptions = {}) {
    this.maxSeriesPerPlugin = options.maxSeriesPerPlugin ?? DEFAULT_MAX_SERIES_PER_PLUGIN;
    this.gaugeTtlMs = options.gaugeTtlMs ?? DEFAULT_GAUGE_TTL_MS;
    this.maxLabelsPerSeries = options.maxLabelsPerSeries ?? DEFAULT_MAX_LABELS;
    this.maxLabelValueLength = options.maxLabelValueLength ?? DEFAULT_MAX_LABEL_VALUE_LENGTH;
    this.now = options.now ?? (() => Date.now());
    this.reservedNames = new Set(DEFAULT_RESERVED_METRICS);
    if (options.reservedMetricNames) {
      for (const name of options.reservedMetricNames) this.reservedNames.add(name);
    }
  }

  /** Marks additional server-owned metric family names as reserved. */
  reserveNames(names: Iterable<string>): void {
    for (const name of names) {
      this.reservedNames.add(name);
    }
  }

  record(pluginId: string, name: string, value: number, tags?: Record<string, string> | null): boolean {
    if (!Number.isFinite(value)) return false;
    const rawCleaned = name.trim().replace(/[^a-zA-Z0-9_:]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
    const metricName = sanitizeMetricName(name);
    if (!metricName || !rawCleaned) return false;

    if (
      this.reservedNames.has(metricName)
      || this.reservedNames.has(rawCleaned)
      || rawCleaned.startsWith("nodejs_")
      || rawCleaned.startsWith("process_")
    ) {
      this.droppedByPlugin.set(pluginId, (this.droppedByPlugin.get(pluginId) ?? 0) + 1);
      return false;
    }

    const kind: PluginMetricKind = tags?._type === "counter" ? "counter" : "gauge";
    if (kind === "counter" && value < 0) return false;

    const schema = BOUNDED_PLUGIN_METRIC_SCHEMAS[metricName];
    if (schema && (schema.kind !== kind || !this.matchesSchemaEnums(schema, tags))) {
      this.droppedByPlugin.set(pluginId, (this.droppedByPlugin.get(pluginId) ?? 0) + 1);
      return false;
    }

    const ts = this.now();
    const existingFamilyKind = this.familyKinds.get(metricName);
    if (existingFamilyKind && existingFamilyKind !== kind) {
      this.pruneAll(ts);
    }
    const currentFamilyKind = this.familyKinds.get(metricName);
    if (currentFamilyKind && currentFamilyKind !== kind) {
      this.droppedByPlugin.set(pluginId, (this.droppedByPlugin.get(pluginId) ?? 0) + 1);
      return false;
    }

    const labels: Record<string, string> = {
      plugin_id: pluginId.slice(0, this.maxLabelValueLength),
    };
    if (tags && typeof tags === "object") {
      let added = 0;
      for (const key of Object.keys(tags).sort()) {
        if (added >= this.maxLabelsPerSeries) break;
        const safeKey = sanitizeLabelKey(key);
        if (!safeKey) continue;
        if (schema && !schema.labelKeys.includes(safeKey)) continue;
        const rawVal = tags[key];
        if (rawVal === undefined || rawVal === null) continue;
        labels[safeKey] = String(rawVal).slice(0, this.maxLabelValueLength);
        added++;
      }
    }

    let bucket = this.plugins.get(pluginId);
    if (!bucket) {
      bucket = new Map();
      this.plugins.set(pluginId, bucket);
    }

    const fp = seriesFingerprint(metricName, labels);
    const existing = bucket.get(fp);
    if (existing) {
      existing.updatedAt = ts;
      existing.value = kind === "counter" ? existing.value + value : value;
      return true;
    }

    if (bucket.size >= this.maxSeriesPerPlugin) {
      if (this.pruneBucket(bucket, ts) > 0) {
        this.reclaimUnusedFamilies();
      }
    }
    if (bucket.size >= this.maxSeriesPerPlugin) {
      this.droppedByPlugin.set(pluginId, (this.droppedByPlugin.get(pluginId) ?? 0) + 1);
      return false;
    }

    this.familyKinds.set(metricName, kind);
    bucket.set(fp, { metricName, kind, labels, value, updatedAt: ts });
    return true;
  }

  private matchesSchemaEnums(schema: BoundedPluginMetricSchema, tags?: Record<string, string> | null): boolean {
    for (const [key, allowed] of Object.entries(schema.enumLabels ?? {})) {
      const raw = tags?.[key];
      if (raw === undefined || raw === null || !allowed.includes(String(raw))) return false;
    }
    return true;
  }

  private pruneBucket(bucket: Map<string, StoredSeries>, ts: number): number {
    let removed = 0;
    for (const [fp, entry] of bucket) {
      if (entry.kind === "gauge" && ts - entry.updatedAt > this.gaugeTtlMs) {
        bucket.delete(fp);
        removed++;
      }
    }
    return removed;
  }

  private pruneAll(ts: number): void {
    let removed = 0;
    for (const bucket of this.plugins.values()) {
      removed += this.pruneBucket(bucket, ts);
    }
    if (removed > 0) {
      this.reclaimUnusedFamilies();
    }
  }

  private reclaimUnusedFamilies(): void {
    const activeFamilies = new Set<string>();
    for (const bucket of this.plugins.values()) {
      for (const entry of bucket.values()) {
        activeFamilies.add(entry.metricName);
      }
    }
    for (const name of this.familyKinds.keys()) {
      if (!activeFamilies.has(name)) {
        this.familyKinds.delete(name);
      }
    }
  }

  /** Number of metric family names currently retained in type metadata (for diagnostics/tests). */
  getTrackedFamilyCount(): number {
    return this.familyKinds.size;
  }

  clear(): void {
    this.plugins.clear();
    this.familyKinds.clear();
    this.droppedByPlugin.clear();
  }

  renderPrometheus(extraReservedNames?: ReadonlySet<string>): string {
    const ts = this.now();
    this.pruneAll(ts);
    const byMetric = new Map<string, { kind: PluginMetricKind; samples: StoredSeries[] }>();

    for (const bucket of this.plugins.values()) {
      for (const entry of bucket.values()) {
        if (this.reservedNames.has(entry.metricName) || extraReservedNames?.has(entry.metricName)) {
          continue;
        }
        let group = byMetric.get(entry.metricName);
        if (!group) {
          group = { kind: entry.kind, samples: [] };
          byMetric.set(entry.metricName, group);
        }
        if (group.kind !== entry.kind) continue;
        group.samples.push(entry);
      }
    }

    const lines: string[] = [];
    for (const metricName of [...byMetric.keys()].sort()) {
      const group = byMetric.get(metricName)!;
      lines.push(`# TYPE ${metricName} ${group.kind}`);
      const sortedSamples = [...group.samples].sort((a, b) =>
        seriesFingerprint(a.metricName, a.labels).localeCompare(seriesFingerprint(b.metricName, b.labels)),
      );
      for (const sample of sortedSamples) {
        const labelPairs = Object.keys(sample.labels)
          .sort()
          .map((k) => `${k}="${escapePrometheusLabelValue(sample.labels[k]!)}"`)
          .join(",");
        lines.push(`${metricName}{${labelPairs}} ${sample.value}`);
      }
    }

    if (this.droppedByPlugin.size > 0 && !extraReservedNames?.has(BRIDGE_DROPPED_METRIC_NAME)) {
      lines.push(`# TYPE ${BRIDGE_DROPPED_METRIC_NAME} counter`);
      for (const pluginId of [...this.droppedByPlugin.keys()].sort()) {
        lines.push(
          `${BRIDGE_DROPPED_METRIC_NAME}{plugin_id="${escapePrometheusLabelValue(pluginId)}"} ${this.droppedByPlugin.get(pluginId)}`,
        );
      }
    }

    return lines.length > 0 ? `${lines.join("\n")}\n` : "";
  }
}

const defaultBridge = new PluginMetricsBridge();

export function getPluginMetricsBridge(): PluginMetricsBridge {
  return defaultBridge;
}

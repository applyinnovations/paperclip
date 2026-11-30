/**
 * Bounded in-memory bridge that exposes plugin-emitted metrics (`ctx.metrics.write`)
 * on the server's Prometheus `/metrics` endpoint.
 *
 * Design invariants:
 * - Metric names and label keys are strictly sanitized to valid Prometheus tokens.
 * - Every metric carries a `plugin_id` label and is prefixed with `paperclip_plugin_`
 *   unless it already starts with `paperclip_`.
 * - Directive tags starting with `_` (such as `_type: "counter" | "gauge"` and
 *   `_sink: "prometheus"`) control storage without being exported as labels.
 * - Cardinality is bounded per plugin (`maxSeriesPerPlugin`) and gauges expire
 *   after `gaugeTtlMs` so transient labels never grow time-series counts unboundedly.
 */

export type PluginMetricKind = "gauge" | "counter";

export interface PluginMetricsBridgeOptions {
  /** Maximum distinct (metric, labels) series retained per plugin. Default 2000. */
  maxSeriesPerPlugin?: number;
  /** Gauge expiry window in ms when not refreshed. Default 15 minutes. */
  gaugeTtlMs?: number;
  /** Maximum labels per series (excluding `plugin_id`). Default 12. */
  maxLabelsPerSeries?: number;
  /** Maximum label value length in characters. Default 128. */
  maxLabelValueLength?: number;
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
  private readonly plugins = new Map<string, Map<string, StoredSeries>>();
  private readonly droppedByPlugin = new Map<string, number>();

  constructor(options: PluginMetricsBridgeOptions = {}) {
    this.maxSeriesPerPlugin = options.maxSeriesPerPlugin ?? DEFAULT_MAX_SERIES_PER_PLUGIN;
    this.gaugeTtlMs = options.gaugeTtlMs ?? DEFAULT_GAUGE_TTL_MS;
    this.maxLabelsPerSeries = options.maxLabelsPerSeries ?? DEFAULT_MAX_LABELS;
    this.maxLabelValueLength = options.maxLabelValueLength ?? DEFAULT_MAX_LABEL_VALUE_LENGTH;
    this.now = options.now ?? (() => Date.now());
  }

  record(pluginId: string, name: string, value: number, tags?: Record<string, string> | null): boolean {
    if (!Number.isFinite(value)) return false;
    const metricName = sanitizeMetricName(name);
    if (!metricName) return false;

    const kind: PluginMetricKind = tags?._type === "counter" ? "counter" : "gauge";
    if (kind === "counter" && value < 0) return false;

    const labels: Record<string, string> = {
      plugin_id: pluginId.slice(0, this.maxLabelValueLength),
    };
    if (tags && typeof tags === "object") {
      let added = 0;
      for (const key of Object.keys(tags).sort()) {
        if (added >= this.maxLabelsPerSeries) break;
        const safeKey = sanitizeLabelKey(key);
        if (!safeKey) continue;
        const rawVal = tags[key];
        if (rawVal === undefined || rawVal === null) continue;
        labels[safeKey] = String(rawVal).slice(0, this.maxLabelValueLength);
        added++;
      }
    }

    const ts = this.now();
    let bucket = this.plugins.get(pluginId);
    if (!bucket) {
      bucket = new Map();
      this.plugins.set(pluginId, bucket);
    }

    const fp = seriesFingerprint(metricName, labels);
    const existing = bucket.get(fp);
    if (existing) {
      existing.updatedAt = ts;
      existing.value = kind === "counter" && existing.kind === "counter" ? existing.value + value : value;
      existing.kind = kind;
      return true;
    }

    if (bucket.size >= this.maxSeriesPerPlugin) {
      this.pruneBucket(bucket, ts);
    }
    if (bucket.size >= this.maxSeriesPerPlugin) {
      this.droppedByPlugin.set(pluginId, (this.droppedByPlugin.get(pluginId) ?? 0) + 1);
      return false;
    }

    bucket.set(fp, { metricName, kind, labels, value, updatedAt: ts });
    return true;
  }

  private pruneBucket(bucket: Map<string, StoredSeries>, ts: number): void {
    for (const [fp, entry] of bucket) {
      if (entry.kind === "gauge" && ts - entry.updatedAt > this.gaugeTtlMs) {
        bucket.delete(fp);
      }
    }
  }

  clear(): void {
    this.plugins.clear();
    this.droppedByPlugin.clear();
  }

  renderPrometheus(): string {
    const ts = this.now();
    const byMetric = new Map<string, { kind: PluginMetricKind; samples: StoredSeries[] }>();

    for (const bucket of this.plugins.values()) {
      this.pruneBucket(bucket, ts);
      for (const entry of bucket.values()) {
        let group = byMetric.get(entry.metricName);
        if (!group) {
          group = { kind: entry.kind, samples: [] };
          byMetric.set(entry.metricName, group);
        }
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

    if (this.droppedByPlugin.size > 0) {
      lines.push("# TYPE paperclip_plugin_metrics_dropped_total counter");
      for (const pluginId of [...this.droppedByPlugin.keys()].sort()) {
        lines.push(
          `paperclip_plugin_metrics_dropped_total{plugin_id="${escapePrometheusLabelValue(pluginId)}"} ${this.droppedByPlugin.get(pluginId)}`,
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

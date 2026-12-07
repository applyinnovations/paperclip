import { appDefinitionSlug, type AppGalleryDisplayEntry } from "./app-definition-display";

type CompiledEndpointRule = {
  order: number;
  slug: string;
  regex: RegExp;
};

function wildcardPatternToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

/**
 * Resolves a connection endpoint URL to the slug of the first gallery entry whose
 * `urlPatterns` match it — the same answer as `getAppDefinitionForUrl`, but the
 * patterns are compiled once per gallery and bucketed by host, and results are
 * cached, so grouping many connections stays linear.
 */
export function createGalleryEndpointSlugMatcher(
  gallery: readonly AppGalleryDisplayEntry[],
): (rawUrl: unknown) => string | null {
  const byExactHost = new Map<string, CompiledEndpointRule[]>();
  const byHostSuffix = new Map<string, CompiledEndpointRule[]>();
  const fallbackRules: CompiledEndpointRule[] = [];

  const pushRule = (
    index: Map<string, CompiledEndpointRule[]>,
    key: string,
    rule: CompiledEndpointRule,
  ) => {
    const list = index.get(key);
    if (list) list.push(rule);
    else index.set(key, [rule]);
  };

  for (let order = 0; order < gallery.length; order += 1) {
    const entry = gallery[order]!;
    const slug = appDefinitionSlug(entry);
    if (!slug) continue;
    const urlPatterns = entry.urlPatterns ?? [];
    for (const pattern of urlPatterns) {
      const rule: CompiledEndpointRule = {
        order,
        slug,
        regex: wildcardPatternToRegExp(pattern),
      };
      const hostMatch = /^https?:\/\/([^/]+)/i.exec(pattern.trim());
      const patternHost = hostMatch?.[1]?.toLowerCase() ?? "";
      if (patternHost && !patternHost.includes("*")) {
        pushRule(byExactHost, patternHost, rule);
      } else {
        const wildcardSuffix = /^\*\.([^/*]+)$/.exec(patternHost)?.[1];
        if (wildcardSuffix) {
          pushRule(byHostSuffix, wildcardSuffix, rule);
        } else {
          fallbackRules.push(rule);
        }
      }
    }
  }

  const cache = new Map<string, string | null>();
  return (rawUrl: unknown): string | null => {
    if (typeof rawUrl !== "string") return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    const cached = cache.get(trimmed);
    if (cached !== undefined) return cached;

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      if (cache.size >= 2000) cache.clear();
      cache.set(trimmed, null);
      return null;
    }
    const normalized = parsed.toString();
    const host = parsed.host.toLowerCase();
    let bestOrder = Number.POSITIVE_INFINITY;
    let bestSlug: string | null = null;

    const checkRules = (rules: CompiledEndpointRule[] | undefined) => {
      if (!rules) return;
      for (const rule of rules) {
        if (rule.order >= bestOrder) break;
        if (rule.regex.test(normalized)) {
          bestOrder = rule.order;
          bestSlug = rule.slug;
          break;
        }
      }
    };

    checkRules(byExactHost.get(host));
    let dotIndex = host.indexOf(".");
    while (dotIndex !== -1) {
      const suffix = host.slice(dotIndex + 1);
      checkRules(byHostSuffix.get(suffix));
      dotIndex = host.indexOf(".", dotIndex + 1);
    }
    checkRules(fallbackRules);

    if (cache.size >= 2000) cache.clear();
    cache.set(trimmed, bestSlug);
    return bestSlug;
  };
}

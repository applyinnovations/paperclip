import { describe, expect, it } from "vitest";
import { CONNECTABLE_APP_DEFINITIONS, getAppDefinitionForUrl } from "@paperclipai/shared";
import type { AppGalleryDisplayEntry } from "./app-definition-display";
import { createGalleryEndpointSlugMatcher } from "./gallery-endpoint-matcher";

function entry(slug: string, urlPatterns: string[]): AppGalleryDisplayEntry {
  return { slug, name: slug, urlPatterns } as unknown as AppGalleryDisplayEntry;
}

describe("createGalleryEndpointSlugMatcher", () => {
  it("matches exact hosts, wildcard subdomains and falls back to other patterns", () => {
    const match = createGalleryEndpointSlugMatcher([
      entry("anthropic", ["https://api.anthropic.com/*"]),
      entry("make", ["https://*.make.com/*"]),
      entry("anywhere", ["*://odd-pattern/*"]),
    ]);
    expect(match("https://api.anthropic.com/v1/account-1")).toBe("anthropic");
    expect(match("https://tenant-7.make.com/mcp")).toBe("make");
    expect(match("https://unmatched.internal.example/mcp")).toBeNull();
    expect(match("not a url")).toBeNull();
    expect(match(undefined)).toBeNull();
    expect(match("   ")).toBeNull();
  });

  it("prefers the earliest gallery entry when several patterns match", () => {
    const match = createGalleryEndpointSlugMatcher([
      entry("first", ["https://*.example.com/*"]),
      entry("second", ["https://api.example.com/*"]),
    ]);
    expect(match("https://api.example.com/mcp")).toBe("first");
  });

  it("reads each entry's urlPatterns once, however many URLs it matches", () => {
    let reads = 0;
    const gallery = [entry("anthropic", ["https://api.anthropic.com/*"]), entry("make", ["https://*.make.com/*"])].map((item) => {
      const patterns = item.urlPatterns;
      const wrapped = { ...item };
      Object.defineProperty(wrapped, "urlPatterns", { enumerable: true, get() { reads += 1; return patterns; } });
      return wrapped;
    });
    const match = createGalleryEndpointSlugMatcher(gallery);
    for (let index = 0; index < 500; index += 1) {
      match(`https://api.anthropic.com/v1/account-${index}`);
      match(`https://tenant-${index}.make.com/mcp`);
    }
    expect(reads).toBe(gallery.length);
  });

  it("agrees with getAppDefinitionForUrl across the shipped gallery", () => {
    const gallery = CONNECTABLE_APP_DEFINITIONS as unknown as AppGalleryDisplayEntry[];
    const match = createGalleryEndpointSlugMatcher(gallery);
    const urls = CONNECTABLE_APP_DEFINITIONS.flatMap((definition) =>
      definition.urlPatterns.map((pattern) => pattern.replace(/\*/g, "x")),
    );
    for (const url of [...urls, "https://unmatched.internal.example/mcp"]) {
      expect(match(url)).toBe(getAppDefinitionForUrl(url, CONNECTABLE_APP_DEFINITIONS)?.slug ?? null);
    }
  });
});

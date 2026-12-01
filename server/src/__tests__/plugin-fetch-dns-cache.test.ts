import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Plugin http.fetch DNS cache (APP-1357): a lost DNS answer must not fail a
// fetch to a host the server resolved moments ago.
const mockLookup = vi.hoisted(() => vi.fn());

vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup: mockLookup,
}));

import {
  clearPluginFetchDnsCache,
  resolvePluginFetchHost,
} from "../services/plugin-host-services.js";

const GITHUB = [{ address: "140.82.112.6", family: 4 }];
const GITHUB_NEW = [{ address: "140.82.112.5", family: 4 }];

describe("plugin fetch DNS cache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockLookup.mockReset();
    clearPluginFetchDnsCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reuses an answer for 30 seconds, then looks up again", async () => {
    mockLookup.mockResolvedValueOnce(GITHUB).mockResolvedValueOnce(GITHUB_NEW);

    expect(await resolvePluginFetchHost("api.github.com")).toEqual(GITHUB);
    vi.advanceTimersByTime(29_000);
    expect(await resolvePluginFetchHost("api.github.com")).toEqual(GITHUB);
    expect(mockLookup).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2_000);
    expect(await resolvePluginFetchHost("api.github.com")).toEqual(GITHUB_NEW);
    expect(mockLookup).toHaveBeenCalledTimes(2);
  });

  it("shares one lookup between concurrent callers", async () => {
    let resolve!: (value: typeof GITHUB) => void;
    mockLookup.mockReturnValueOnce(new Promise((r) => { resolve = r; }));

    const calls = Promise.all([
      resolvePluginFetchHost("api.github.com"),
      resolvePluginFetchHost("api.github.com"),
      resolvePluginFetchHost("api.github.com"),
    ]);
    resolve(GITHUB);

    expect(await calls).toEqual([GITHUB, GITHUB, GITHUB]);
    expect(mockLookup).toHaveBeenCalledTimes(1);
  });

  it("answers from a recent result when a fresh lookup times out", async () => {
    mockLookup.mockResolvedValueOnce(GITHUB).mockReturnValueOnce(new Promise(() => {}));

    await resolvePluginFetchHost("api.github.com");
    vi.advanceTimersByTime(60_000);

    const second = resolvePluginFetchHost("api.github.com");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await second).toEqual(GITHUB);
  });

  it("fails once the last answer is more than 10 minutes old", async () => {
    mockLookup
      .mockResolvedValueOnce(GITHUB)
      .mockRejectedValueOnce(Object.assign(new Error("getaddrinfo EAI_AGAIN api.github.com"), { code: "EAI_AGAIN" }));

    await resolvePluginFetchHost("api.github.com");
    vi.advanceTimersByTime(11 * 60_000);

    await expect(resolvePluginFetchHost("api.github.com")).rejects.toThrow("EAI_AGAIN");
  });

  it("times out a lookup that never answers and caches nothing", async () => {
    mockLookup.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce(GITHUB);

    const first = resolvePluginFetchHost("api.github.com");
    const assertion = expect(first).rejects.toThrow("DNS lookup timed out after 5000ms for api.github.com");
    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;

    expect(await resolvePluginFetchHost("api.github.com")).toEqual(GITHUB);
    expect(mockLookup).toHaveBeenCalledTimes(2);
  });

  it("does not cache IP literals", async () => {
    mockLookup.mockResolvedValue([{ address: "1.1.1.1", family: 4 }]);

    await resolvePluginFetchHost("1.1.1.1");
    await resolvePluginFetchHost("1.1.1.1");
    expect(mockLookup).toHaveBeenCalledTimes(2);
  });
});

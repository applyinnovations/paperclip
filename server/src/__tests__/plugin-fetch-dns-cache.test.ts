import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Plugin http.fetch DNS cache (APP-1357): a lost DNS answer must not fail a
// fetch to a host the server resolved moments ago.
const mockLookup = vi.hoisted(() => vi.fn());
const mockHttpsRequest = vi.hoisted(() => vi.fn());

vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup: mockLookup,
}));

vi.mock("node:https", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:https")>()),
  request: mockHttpsRequest,
}));

import { buildHostServices } from "../services/plugin-host-services.js";
import {
  clearPluginFetchDnsCache,
  resolvePluginFetchHost as resolveWithTimeout,
} from "../services/plugin-fetch-dns-cache.js";

// http.fetch passes its 5 s DNS_LOOKUP_TIMEOUT_MS.
const resolvePluginFetchHost = (hostname: string) => resolveWithTimeout(hostname, 5_000);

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

// The cache must not weaken the SSRF guard in http.fetch: cached and stale
// answers go through the same private-range filter and IP pinning as a fresh
// lookup. These tests call the real http.fetch handler and record every
// outbound connection.
describe("plugin http.fetch with cached DNS answers", () => {
  const PRIVATE_ONLY = [
    { address: "10.0.0.5", family: 4 },
    { address: "169.254.169.254", family: 4 },
    { address: "::1", family: 6 },
  ];
  const MIXED = [
    { address: "10.0.0.5", family: 4 },
    { address: "140.82.112.6", family: 4 },
  ];
  const URL = "https://api.github.com/repos/o/r";
  const eventBus = {
    forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() }),
  } as any;
  let services: ReturnType<typeof buildHostServices>;

  function answerRequests() {
    mockHttpsRequest.mockImplementation((_options: unknown, onResponse: (res: unknown) => void) => {
      const req = Object.assign(new EventEmitter(), {
        write: vi.fn(),
        end: () => {
          const res = Object.assign(new PassThrough(), {
            statusCode: 200,
            statusMessage: "OK",
            headers: {},
          });
          onResponse(res);
          res.end("{}");
        },
      });
      return req;
    });
  }

  function connectedHosts(): string[] {
    return mockHttpsRequest.mock.calls.map(([options]) => (options as { host: string }).host);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    mockLookup.mockReset();
    mockHttpsRequest.mockReset();
    answerRequests();
    clearPluginFetchDnsCache();
    // http.fetch does not use the database.
    services = buildHostServices({} as any, "plugin-id", "dns-cache-test", eventBus);
  });

  afterEach(() => {
    services.dispose();
    vi.useRealTimers();
  });

  it("rejects a cached private-only answer without a request", async () => {
    mockLookup.mockResolvedValueOnce(PRIVATE_ONLY);

    await expect(services.http.fetch({ url: URL })).rejects.toThrow("private/reserved ranges");
    vi.advanceTimersByTime(10_000);
    await expect(services.http.fetch({ url: URL })).rejects.toThrow("private/reserved ranges");

    expect(mockLookup).toHaveBeenCalledTimes(1); // the second call used the cache
    expect(mockHttpsRequest).not.toHaveBeenCalled();
  });

  it("rejects a stale private-only answer without a request when the lookup times out", async () => {
    mockLookup.mockResolvedValueOnce(PRIVATE_ONLY).mockReturnValueOnce(new Promise(() => {}));

    await expect(services.http.fetch({ url: URL })).rejects.toThrow("private/reserved ranges");
    vi.advanceTimersByTime(60_000);

    const second = services.http.fetch({ url: URL });
    const assertion = expect(second).rejects.toThrow("private/reserved ranges");
    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;

    expect(mockLookup).toHaveBeenCalledTimes(2); // the stale answer was used
    expect(mockHttpsRequest).not.toHaveBeenCalled();
  });

  it("connects only to the public address of a cached mixed answer", async () => {
    mockLookup.mockResolvedValueOnce(MIXED);

    await expect(services.http.fetch({ url: URL })).resolves.toMatchObject({ status: 200 });
    vi.advanceTimersByTime(10_000);
    await expect(services.http.fetch({ url: URL })).resolves.toMatchObject({ status: 200 });

    expect(mockLookup).toHaveBeenCalledTimes(1);
    expect(connectedHosts()).toEqual(["140.82.112.6", "140.82.112.6"]);
    expect(mockHttpsRequest.mock.calls[1]![0]).toMatchObject({
      servername: "api.github.com",
      headers: expect.objectContaining({ host: "api.github.com" }),
    });
  });

  it("connects only to the public address of a stale mixed answer when the lookup fails", async () => {
    mockLookup
      .mockResolvedValueOnce(MIXED)
      .mockRejectedValueOnce(Object.assign(new Error("getaddrinfo EAI_AGAIN api.github.com"), { code: "EAI_AGAIN" }));

    await expect(services.http.fetch({ url: URL })).resolves.toMatchObject({ status: 200 });
    vi.advanceTimersByTime(60_000);
    await expect(services.http.fetch({ url: URL })).resolves.toMatchObject({ status: 200 });

    expect(mockLookup).toHaveBeenCalledTimes(2); // the stale answer was used
    expect(connectedHosts()).toEqual(["140.82.112.6", "140.82.112.6"]);
  });
});

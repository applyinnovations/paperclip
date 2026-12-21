import { createServer, type Server } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Plugin http.fetch DNS cache (APP-1357): a lost DNS answer must not fail a
// fetch to a host the server resolved moments ago.
const mockLookup = vi.hoisted(() => vi.fn());

vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup: mockLookup,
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

// The cache must not weaken the SSRF guard in http.fetch. Plugin fetches go
// through upstream's guardedRemoteHttpFetch with the cache as its lookup, so a
// cached or stale answer is filtered for private/reserved addresses and the
// socket is pinned to an approved address on every request. These tests call
// the real http.fetch handler; the socket factory records every address the
// guard dials and connects to a local HTTP server instead.
describe("plugin http.fetch with cached DNS answers", () => {
  const PUBLIC = "140.82.112.6";
  const PRIVATE_ONLY = [
    { address: "10.0.0.5", family: 4 },
    { address: "169.254.169.254", family: 4 },
    { address: "::1", family: 6 },
  ];
  const MIXED = [
    { address: "10.0.0.5", family: 4 },
    { address: PUBLIC, family: 4 },
  ];
  const URL = "http://api.github.com/repos/o/r";
  const PRIVATE_ERROR = /cannot resolve to private or reserved network addresses/;
  const eventBus = {
    forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() }),
  } as any;
  let server: Server;
  let port: number;
  let hostHeaders: string[];
  let dialled: string[];
  let services: ReturnType<typeof buildHostServices>;

  beforeAll(async () => {
    server = createServer((req, res) => {
      hostHeaders.push(String(req.headers.host));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    // Only the clock the cache and the guard's deadlines read; real socket I/O
    // must keep running.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    mockLookup.mockReset();
    clearPluginFetchDnsCache();
    hostHeaders = [];
    dialled = [];
    // http.fetch does not use the database. No lookup override: the guard
    // resolves through the plugin DNS cache, as in production.
    services = buildHostServices({} as any, "plugin-id", "dns-cache-test", eventBus, undefined, {
      httpFetchGuard: {
        socketFactory: (target): Socket => {
          dialled.push(target.address);
          const socket = netConnect({ host: "127.0.0.1", port });
          Object.defineProperty(socket, "remoteAddress", { configurable: true, get: () => target.address });
          return socket;
        },
      },
    });
  });

  afterEach(() => {
    services.dispose();
    vi.useRealTimers();
  });

  it("serves fetches within 30 seconds from one cached answer, pinning each request to it", async () => {
    mockLookup.mockResolvedValueOnce([{ address: PUBLIC, family: 4 }]);

    await expect(services.http.fetch({ url: URL })).resolves.toMatchObject({ status: 200 });
    vi.advanceTimersByTime(10_000);
    await expect(services.http.fetch({ url: URL })).resolves.toMatchObject({ status: 200 });

    expect(mockLookup).toHaveBeenCalledTimes(1);
    expect(mockLookup).toHaveBeenCalledWith("api.github.com", { all: true });
    expect(dialled).toEqual([PUBLIC, PUBLIC]);
    expect(hostHeaders).toEqual(["api.github.com", "api.github.com"]);
  });

  it("shares one lookup between concurrent fetches", async () => {
    let resolve!: (value: { address: string; family: number }[]) => void;
    mockLookup.mockReturnValueOnce(new Promise((r) => { resolve = r; }));

    const fetches = Promise.all([
      services.http.fetch({ url: URL }),
      services.http.fetch({ url: URL }),
    ]);
    resolve([{ address: PUBLIC, family: 4 }]);

    expect((await fetches).map((res) => res.status)).toEqual([200, 200]);
    expect(mockLookup).toHaveBeenCalledTimes(1);
    expect(dialled).toEqual([PUBLIC, PUBLIC]);
  });

  it("uses the last answer when a fresh lookup fails", async () => {
    mockLookup
      .mockResolvedValueOnce([{ address: PUBLIC, family: 4 }])
      .mockRejectedValueOnce(Object.assign(new Error("getaddrinfo EAI_AGAIN api.github.com"), { code: "EAI_AGAIN" }));

    await expect(services.http.fetch({ url: URL })).resolves.toMatchObject({ status: 200 });
    vi.advanceTimersByTime(60_000);
    await expect(services.http.fetch({ url: URL })).resolves.toMatchObject({ status: 200 });

    expect(mockLookup).toHaveBeenCalledTimes(2); // the stale answer stood in for the failed one
    expect(dialled).toEqual([PUBLIC, PUBLIC]);
  });

  it("uses the last answer when a fresh lookup times out, before the guard's own DNS deadline", async () => {
    mockLookup
      .mockResolvedValueOnce([{ address: PUBLIC, family: 4 }])
      .mockReturnValueOnce(new Promise(() => {}));

    await expect(services.http.fetch({ url: URL })).resolves.toMatchObject({ status: 200 });
    vi.advanceTimersByTime(60_000);

    const second = services.http.fetch({ url: URL });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(second).resolves.toMatchObject({ status: 200 });

    expect(mockLookup).toHaveBeenCalledTimes(2);
    expect(dialled).toEqual([PUBLIC, PUBLIC]);
  });

  it("rejects a cached private-only answer without opening a socket", async () => {
    mockLookup.mockResolvedValueOnce(PRIVATE_ONLY);

    await expect(services.http.fetch({ url: URL })).rejects.toThrow(PRIVATE_ERROR);
    vi.advanceTimersByTime(10_000);
    await expect(services.http.fetch({ url: URL })).rejects.toThrow(PRIVATE_ERROR);

    expect(mockLookup).toHaveBeenCalledTimes(1); // the second call used the cache
    expect(dialled).toEqual([]);
  });

  it("rejects a stale private-only answer without opening a socket when the lookup times out", async () => {
    mockLookup.mockResolvedValueOnce(PRIVATE_ONLY).mockReturnValueOnce(new Promise(() => {}));

    await expect(services.http.fetch({ url: URL })).rejects.toThrow(PRIVATE_ERROR);
    vi.advanceTimersByTime(60_000);

    const second = services.http.fetch({ url: URL });
    const assertion = expect(second).rejects.toThrow(PRIVATE_ERROR);
    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;

    expect(mockLookup).toHaveBeenCalledTimes(2); // the stale answer was used
    expect(dialled).toEqual([]);
  });

  it("rejects a cached or stale mixed public/private answer without opening a socket", async () => {
    mockLookup
      .mockResolvedValueOnce(MIXED)
      .mockRejectedValueOnce(Object.assign(new Error("getaddrinfo EAI_AGAIN api.github.com"), { code: "EAI_AGAIN" }));

    await expect(services.http.fetch({ url: URL })).rejects.toThrow(PRIVATE_ERROR);
    vi.advanceTimersByTime(10_000);
    await expect(services.http.fetch({ url: URL })).rejects.toThrow(PRIVATE_ERROR);
    vi.advanceTimersByTime(60_000);
    await expect(services.http.fetch({ url: URL })).rejects.toThrow(PRIVATE_ERROR);

    expect(mockLookup).toHaveBeenCalledTimes(2); // cached, then stale after a failed lookup
    expect(dialled).toEqual([]);
  });
});

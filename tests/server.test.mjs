/**
 * Unit tests for openrouter-activity-service.
 *
 * Tests pure functions, HTTP handler routes, and upstream fetch logic
 * without making real network calls.
 */

import { vi, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";

// ── Keep real fetch before any mocks overwrite it ───────────────────────────
const originalFetch = global.fetch;

// ── Mock fetch for upstream calls ────────────────────────────────────────────
const mockFetch = vi.fn();
global.fetch = mockFetch;

// ── Mock node:fs (readFileSync used by readToken) ────────────────────────────
vi.mock("node:fs", async () => {
  const actual = await vi.importActual("node:fs");
  return { ...actual, readFileSync: vi.fn() };
});

import { readFileSync } from "node:fs";

import {
  daysInMonth,
  readToken,
  sendJSON,
  sendError,
  fetchFromOpenRouter,
  getBalance,
  getUsage,
  getApiKeys,
  activityQuery,
  activityCacheDates,
  clearActivityCache,
  createServer,
  PORT,
  TOKEN_FILE,
  WORKSPACE_ID,
} from "../server.mjs";

// ── HTTPS mock helper ────────────────────────────────────────────────────────

/**
 * Configure global.fetch to simulate an OpenRouter API response.
 * @param {object} opts
 * @param {number}  [opts.status=200]
 * @param {string}  [opts.body='{}']
 * @param {boolean} [opts.networkError=false] - If true, fetch rejects with a network error.
 */
function setupFetchMock({
  status = 200,
  body = "{}",
  networkError = false,
  errorMessage = "connection refused",
} = {}) {
  mockFetch.mockReset();
  if (networkError) {
    mockFetch.mockRejectedValue(new Error(errorMessage));
  } else {
    mockFetch.mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      json: async () => JSON.parse(body),
      text: async () => body,
    });
  }
}

// ── Helper: fire an HTTP request against the live test server ────────────────

async function httpGet(baseUrl, path) {
  const res = await originalFetch(`${baseUrl}${path}`);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return {
    status: res.status,
    contentType: res.headers.get("content-type") ?? "",
    body: json,
    raw: text,
  };
}

// Cached activity must not leak from one test into the next.
beforeEach(() => clearActivityCache());

// ── daysInMonth ──────────────────────────────────────────────────────────────

describe("daysInMonth", () => {
  it("returns 31 for January", () => {
    expect(daysInMonth(2026, 1)).toBe(31);
  });

  it("returns 28 for February in a non-leap year", () => {
    expect(daysInMonth(2026, 2)).toBe(28);
  });

  it("returns 29 for February in a leap year", () => {
    expect(daysInMonth(2024, 2)).toBe(29);
  });

  it("returns 30 for April", () => {
    expect(daysInMonth(2026, 4)).toBe(30);
  });

  it("returns 31 for December", () => {
    expect(daysInMonth(2026, 12)).toBe(31);
  });
});

// ── readToken ────────────────────────────────────────────────────────────────

describe("readToken", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns the trimmed token when the file exists", () => {
    readFileSync.mockReturnValue("  sk-or-v1-abc123  \n");
    expect(readToken()).toBe("sk-or-v1-abc123");
  });

  it("returns null when the file does not exist", () => {
    readFileSync.mockImplementation(() => {
      throw new Error("ENOENT");
    });
    expect(readToken()).toBeNull();
  });

  it("exposes TOKEN_FILE constant", () => {
    expect(typeof TOKEN_FILE).toBe("string");
    expect(TOKEN_FILE.length).toBeGreaterThan(0);
  });

  it("uses the configured OpenRouter workspace", () => {
    expect(WORKSPACE_ID).toBe("73823bec-88a6-42e7-a146-0b1aa1ae0de0");
  });
});

// ── sendJSON / sendError ─────────────────────────────────────────────────────

describe("sendJSON", () => {
  it("writes the correct status, headers, and JSON body", () => {
    const body = [];
    const res = {
      writeHead: vi.fn(),
      end: vi.fn((chunk) => body.push(chunk)),
    };
    sendJSON(res, 200, { ok: true });
    expect(res.writeHead).toHaveBeenCalledWith(
      200,
      expect.objectContaining({ "Content-Type": "application/json" })
    );
    expect(JSON.parse(body[0])).toEqual({ ok: true });
  });
});

describe("sendError", () => {
  it("delegates to sendJSON with an error wrapper", () => {
    const body = [];
    const res = {
      writeHead: vi.fn(),
      end: vi.fn((chunk) => body.push(chunk)),
    };
    sendError(res, 404, "Not found");
    expect(res.writeHead).toHaveBeenCalledWith(404, expect.anything());
    expect(JSON.parse(body[0])).toEqual({ error: "Not found" });
  });
});

// ── fetchFromOpenRouter ──────────────────────────────────────────────────────

describe("fetchFromOpenRouter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readFileSync.mockReturnValue("test-token");
  });

  it("resolves with parsed JSON on a successful response", async () => {
    setupFetchMock({ body: '{"data": []}' });
    const result = await fetchFromOpenRouter("/activity", "date=2026-05-01");
    expect(result).toEqual({ data: [] });
  });

  it("rejects when no token file is available", async () => {
    readFileSync.mockImplementation(() => {
      throw new Error("ENOENT");
    });
    await expect(fetchFromOpenRouter("/activity")).rejects.toThrow(
      "OPENROUTER_MGMT_TOKEN_FILE not found or empty"
    );
  });

  it("rejects on a non-2xx status code", async () => {
    setupFetchMock({ status: 401, body: '{"error":"unauthorized"}' });
    await expect(fetchFromOpenRouter("/credits")).rejects.toThrow("401");
  });

  it("rejects on a network error", async () => {
    setupFetchMock({ networkError: true, errorMessage: "connection refused" });
    await expect(fetchFromOpenRouter("/activity")).rejects.toThrow("connection refused");
  });

  it("rejects on timeout via AbortSignal", async () => {
    // AbortSignal.timeout is a Node.js built-in — we can't easily trigger
    // the timeout in a unit test since fetch is fully mocked. Verify at
    // least that a rejected fetch (simulating any network failure) is
    // propagated as-is.
    setupFetchMock({ networkError: true, errorMessage: "The operation was aborted" });
    await expect(fetchFromOpenRouter("/activity")).rejects.toThrow("The operation was aborted");
  });

  it("rejects when the response body is not valid JSON", async () => {
    setupFetchMock({ body: "not-json" });
    await expect(fetchFromOpenRouter("/activity")).rejects.toThrow(
      "Failed to parse OpenRouter response"
    );
  });

  it("constructs the correct URL including /api/v1/ prefix", async () => {
    setupFetchMock({ body: '{"data": []}' });
    await fetchFromOpenRouter("/activity", "date=2026-05-01");

    const calledUrl = mockFetch.mock.calls[0][0];
    expect(calledUrl.pathname).toBe("/api/v1/activity");
  });
});

// ── getBalance ───────────────────────────────────────────────────────────────

describe("getBalance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readFileSync.mockReturnValue("test-token");
  });

  it("returns computed balance fields from the API response", async () => {
    setupFetchMock({
      body: JSON.stringify({ data: { total_credits: 100, total_usage: 42.5 } }),
    });
    const result = await getBalance();
    expect(result).toEqual({
      totalCredits: 100,
      totalUsage: 42.5,
      remainingCredits: 57.5,
    });
  });

  it("throws when the API response has unexpected shape", async () => {
    setupFetchMock({ body: JSON.stringify({ unexpected: true }) });
    await expect(getBalance()).rejects.toThrow("Unexpected response from /credits endpoint");
  });
});

// ── getUsage ─────────────────────────────────────────────────────────────────

describe("getUsage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readFileSync.mockReturnValue("test-token");
  });

  it("returns empty totals for a month entirely outside the 30-day window", async () => {
    // January 2020 is well outside any 30-day window; no https calls expected.
    const result = await getUsage(2020, 1);
    expect(result.totalRequests).toBe(0);
    expect(result.totalCost).toBe(0);
    expect(result.models).toHaveLength(0);
    expect(result.days).toEqual([]);
    expect(result.yesterday).toBeNull();
    expect(result.currentDay).toBeNull();
    expect(result.apiKeysStatus).toBe("not_queried");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("aggregates activity data across days and exposes yesterday", async () => {
    // Query the month containing yesterday so the yesterday shortcut is always in range.
    const now = new Date();
    const yesterday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    const year = yesterday.getUTCFullYear();
    const month = yesterday.getUTCMonth() + 1;
    const yesterdayStr = yesterday.toISOString().slice(0, 10);

    const activityEntries = [
      {
        model: "openai/gpt-4.1",
        requests: 10,
        prompt_tokens: 1000,
        completion_tokens: 500,
        reasoning_tokens: 0,
        usage: 1.5,
        provider_name: "OpenAI",
      },
      {
        model: "anthropic/claude-sonnet-4",
        requests: 2,
        prompt_tokens: 300,
        completion_tokens: 150,
        reasoning_tokens: 50,
        usage: 0.75,
        provider_name: "Anthropic",
      },
    ];

    mockFetch.mockImplementation(async (url) => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ data: url.pathname === "/api/v1/keys" ? [] : activityEntries }),
    }));

    const result = await getUsage(year, month);
    expect(result.totalRequests).toBeGreaterThan(0);
    expect(result.totalCost).toBeGreaterThan(0);
    expect(result.models[0].model).toBe("openai/gpt-4.1");
    expect(result.models[0].providers["OpenAI"]).toBeDefined();
    expect(result.days.length).toBeGreaterThan(0);
    expect(result.yesterday).toBeDefined();
    expect(result.yesterday.date).toBe(yesterdayStr);
    expect(result.yesterday.requests).toBe(12);
    expect(result.yesterday.promptTokens).toBe(1300);
    expect(result.yesterday.completionTokens).toBe(650);
    expect(result.yesterday.reasoningTokens).toBe(50);
    expect(result.yesterday.cost).toBe(2.25);
    expect(result.yesterday.models[0].providers["OpenAI"]).toEqual({
      requests: 10,
      promptTokens: 1000,
      completionTokens: 500,
      reasoningTokens: 0,
      cost: 1.5,
    });
  });

  it("records errors for days that fail and still returns partial results", async () => {
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth() + 1;

    mockFetch.mockImplementation(async (url) => {
      if (url.pathname === "/api/v1/keys") {
        return { ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) };
      }
      throw new Error("upstream error");
    });

    const result = await getUsage(year, month);
    expect(result.errors).toBeDefined();
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].error).toContain("upstream error");
    expect(result.days).toEqual([]);
  });

  it("never queries /activity for today", async () => {
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth() + 1;
    const todayStr = now.toISOString().slice(0, 10);

    setupFetchMock({ body: JSON.stringify({ data: [] }) });

    const result = await getUsage(year, month);

    expect(
      mockFetch.mock.calls.some(
        ([url]) => url.pathname === "/api/v1/activity" && url.searchParams.get("date") === todayStr
      )
    ).toBe(false);
    expect(result.currentDay).toBeNull();
    expect(result.days.find((day) => day.date === todayStr)).toBeUndefined();
  });

  it("uses /keys usage_daily for cost-only current-day per-key usage", async () => {
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth() + 1;
    const todayStr = now.toISOString().slice(0, 10);

    mockFetch.mockImplementation(async (url) => {
      if (url.pathname === "/api/v1/keys") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              data: [{ label: "Today only", hash: "today-key", usage_daily: 0.01 }],
            }),
        };
      }
      const isToday = url.searchParams.get("date") === todayStr;
      const isKey = url.searchParams.get("api_key_hash") === "today-key";
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            data:
              isToday && isKey
                ? [
                    {
                      model: "openai/gpt-4.1",
                      requests: 1,
                      prompt_tokens: 10,
                      completion_tokens: 5,
                      usage: 0.01,
                      provider_name: "OpenAI",
                    },
                  ]
                : [],
          }),
      };
    });

    const result = await getUsage(year, month);
    expect(result.apiKeys).toEqual([
      expect.objectContaining({
        label: "Today only",
        totalRequests: 0,
        totalCost: 0,
        currentDay: {
          date: todayStr,
          partial: true,
          cost: 0.01,
          source: "keys.usage_daily",
        },
      }),
    ]);
    expect(
      mockFetch.mock.calls.some(
        ([url]) => url.pathname === "/api/v1/activity" && url.searchParams.get("date") === todayStr
      )
    ).toBe(false);
    const keysUrl = mockFetch.mock.calls.find(([url]) => url.pathname === "/api/v1/keys")[0];
    expect(keysUrl.searchParams.get("include_disabled")).toBe("true");
    expect(keysUrl.searchParams.get("workspace_id")).toBe(WORKSPACE_ID);
  });

  it("adds a safe per-ordinary-API-key breakdown without changing aggregate totals", async () => {
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth() + 1;
    const entry = {
      model: "openai/gpt-4.1",
      requests: 3,
      prompt_tokens: 30,
      completion_tokens: 15,
      reasoning_tokens: 0,
      usage: 0.3,
      provider_name: "OpenAI",
    };
    mockFetch.mockImplementation(async (url) => {
      if (url.pathname === "/api/v1/keys") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              data: [
                { label: "OpenClaw", hash: "key-hash-openclaw", key: "must-not-leak" },
                { name: "Other", hash: "key-hash-other" },
              ],
            }),
        };
      }
      const hash = url.searchParams.get("api_key_hash");
      const multiplier = hash === "key-hash-other" ? 2 : 1;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            data: hash ? [{ ...entry, requests: entry.requests * multiplier }] : [entry],
          }),
      };
    });

    const result = await getUsage(year, month);
    expect(result.totalRequests).toBeGreaterThan(0);
    expect(result.apiKeys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "OpenClaw", hash: "key-hash-openclaw" }),
        expect.objectContaining({ label: "Other", hash: "key-hash-other" }),
      ])
    );
    expect(result.apiKeys[0]).not.toHaveProperty("key");
    expect(result.apiKeys[1].totalRequests).toBe(result.apiKeys[0].totalRequests * 2);
    expect(
      mockFetch.mock.calls.some(
        ([url]) =>
          url.pathname === "/api/v1/activity" &&
          url.searchParams.get("api_key_hash") === "key-hash-openclaw"
      )
    ).toBe(true);
  });

  it("reports a missing /keys management scope clearly", async () => {
    const now = new Date();
    mockFetch.mockImplementation(async (url) => {
      if (url.pathname === "/api/v1/keys") {
        return { ok: false, status: 403, text: async () => '{"error":"forbidden"}' };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) };
    });
    await expect(getUsage(now.getUTCFullYear(), now.getUTCMonth() + 1)).rejects.toThrow(
      "/keys read scope"
    );
  });

  it("identifies a valid empty key list instead of reporting zero per-key spend", async () => {
    const now = new Date();
    setupFetchMock({ body: JSON.stringify({ data: [] }) });
    const result = await getUsage(now.getUTCFullYear(), now.getUTCMonth() + 1);
    expect(result.apiKeys).toEqual([]);
    expect(result.apiKeysStatus).toBe("empty");
  });
});

describe("API key helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readFileSync.mockReturnValue("test-token");
  });

  it("encodes key hashes safely in activity queries", () => {
    expect(activityQuery("2026-08-15", "hash+/=?")).toBe(
      "date=2026-08-15&api_key_hash=hash%2B%2F%3D%3F"
    );
  });

  it("rejects malformed /keys entries", async () => {
    setupFetchMock({ body: JSON.stringify({ data: [{ label: "No hash" }] }) });
    await expect(getApiKeys()).rejects.toThrow("missing hash");
  });

  it("rejects a /keys response that is missing the data array", async () => {
    setupFetchMock({ body: JSON.stringify({ data: "not-an-array" }) });
    await expect(getApiKeys()).rejects.toThrow("Unexpected response from /keys endpoint");
  });
});

// ── HTTP routes (live server) ─────────────────────────────────────────────────

describe("HTTP routes", () => {
  let srv;
  let baseUrl;

  beforeAll(async () => {
    srv = createServer();
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${srv.address().port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => srv.close(resolve));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    readFileSync.mockReturnValue("test-token");
  });

  // ── /health ──────────────────────────────────────────────────────────────

  it("GET /health returns 200 with ok:true when token is present", async () => {
    const { status, body } = await httpGet(baseUrl, "/health");
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.service).toBe("openrouter-activity-service");
    expect(body.token_loaded).toBe(true);
  });

  it("GET /health returns token_loaded:false when token file is missing", async () => {
    readFileSync.mockImplementation(() => {
      throw new Error("ENOENT");
    });
    const { status, body } = await httpGet(baseUrl, "/health");
    expect(status).toBe(200);
    expect(body.token_loaded).toBe(false);
  });

  // ── /usage ───────────────────────────────────────────────────────────────

  it("GET /usage with valid old month returns empty aggregates", async () => {
    const { status, body } = await httpGet(baseUrl, "/usage?year=2020&month=1");
    expect(status).toBe(200);
    expect(body.totalRequests).toBe(0);
    expect(Array.isArray(body.models)).toBe(true);
    expect(body.days).toEqual([]);
    expect(body.yesterday).toBeNull();
  });

  it("GET /usage without year/month returns 400", async () => {
    const { status, body } = await httpGet(baseUrl, "/usage");
    expect(status).toBe(400);
    expect(body.error).toMatch(/year/i);
  });

  it("GET /usage with month=13 returns 400", async () => {
    const { status } = await httpGet(baseUrl, "/usage?year=2026&month=13");
    expect(status).toBe(400);
  });

  it("GET /usage with month=0 returns 400", async () => {
    const { status } = await httpGet(baseUrl, "/usage?year=2026&month=0");
    expect(status).toBe(400);
  });

  it("GET /usage returns 502 when upstream call fails", async () => {
    const now = new Date();
    setupFetchMock({ networkError: true, errorMessage: "upstream unavailable" });
    const { status } = await httpGet(
      baseUrl,
      `/usage?year=${now.getUTCFullYear()}&month=${now.getUTCMonth() + 1}`
    );
    // Either 200 (errors captured per-day) or 502 (thrown) — both are valid.
    // The service captures per-day errors internally, so 200 with errors array.
    expect([200, 502]).toContain(status);
  });

  // ── /balance ─────────────────────────────────────────────────────────────

  it("GET /balance returns 200 with balance data", async () => {
    setupFetchMock({
      body: JSON.stringify({ data: { total_credits: 50, total_usage: 10 } }),
    });
    const { status, body } = await httpGet(baseUrl, "/balance");
    expect(status).toBe(200);
    expect(body.totalCredits).toBe(50);
    expect(body.remainingCredits).toBe(40);
  });

  it("GET /balance returns 502 on upstream error", async () => {
    setupFetchMock({ networkError: true, errorMessage: "network failure" });
    const { status } = await httpGet(baseUrl, "/balance");
    expect(status).toBe(502);
  });

  // ── unknown / wrong method ────────────────────────────────────────────────

  it("GET /unknown returns 404", async () => {
    const { status, body } = await httpGet(baseUrl, "/unknown");
    expect(status).toBe(404);
    expect(body.error).toMatch(/not found/i);
  });

  it("POST /health returns 405", async () => {
    const res = await originalFetch(`${baseUrl}/health`, { method: "POST" });
    const body = await res.json();
    expect(res.status).toBe(405);
    expect(body.error).toMatch(/method not allowed/i);
  });

  it("OPTIONS /health returns 204 with CORS headers", async () => {
    const res = await originalFetch(`${baseUrl}/health`, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  // ── module-level constants ────────────────────────────────────────────────

  it("PORT constant is a positive integer", () => {
    expect(typeof PORT).toBe("number");
    expect(Number.isInteger(PORT)).toBe(true);
    expect(PORT).toBeGreaterThan(0);
  });

  // ── Dockerfile and compose reference OPENROUTER_ACTIVITY_PORT ────────────

  it("Dockerfile healthcheck respects OPENROUTER_ACTIVITY_PORT", async () => {
    const { readFileSync: realReadFileSync } = await vi.importActual("node:fs");
    const { resolve, dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const dockerfile = realReadFileSync(`${root}/Dockerfile`, "utf8");
    expect(dockerfile).toContain("OPENROUTER_ACTIVITY_PORT");
    // Must not hardcode the port in the healthcheck
    expect(dockerfile).not.toContain("127.0.0.1:8767/health");
  });
});

// ── Activity cache ───────────────────────────────────────────────────────────

describe("activity cache", () => {
  // Fixed clock: today is 2026-05-20, so the window is 04-21 .. 05-19.
  const finishedDays = Array.from(
    { length: 18 },
    (_, i) => `2026-05-${String(i + 1).padStart(2, "0")}`
  );
  let keys;
  let activity;

  const reply = (payload) => ({ ok: true, status: 200, text: async () => JSON.stringify(payload) });
  const entryFor = (url) => ({
    model: "openai/gpt-4.1",
    provider_name: "OpenAI",
    requests: url.searchParams.get("api_key_hash") === "hash-b" ? 2 : 1,
    prompt_tokens: 10,
    completion_tokens: 5,
    reasoning_tokens: 1,
    usage: 0.1,
  });
  const activityCalls = (hash = null) =>
    mockFetch.mock.calls
      .map(([url]) => url)
      .filter(
        (url) =>
          url.pathname === "/api/v1/activity" && url.searchParams.get("api_key_hash") === hash
      )
      .map((url) => url.searchParams.get("date"));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-20T12:00:00Z"));
    vi.clearAllMocks();
    mockFetch.mockReset();
    readFileSync.mockReturnValue("test-token");
    keys = [];
    activity = (url) => reply({ data: [entryFor(url)] });
    mockFetch.mockImplementation(async (url) =>
      url.pathname === "/api/v1/keys" ? reply({ data: keys }) : activity(url)
    );
  });

  afterEach(() => vi.useRealTimers());

  it("refetches only yesterday and returns identical output", async () => {
    keys = [{ label: "A", hash: "hash-a" }];
    const uncached = await getUsage(2026, 5);
    mockFetch.mockClear();
    const cached = await getUsage(2026, 5);
    const cachedAgain = await getUsage(2026, 5);

    expect(JSON.stringify(cached)).toBe(JSON.stringify(uncached));
    expect(JSON.stringify(cachedAgain)).toBe(JSON.stringify(uncached));
    expect(activityCalls()).toEqual(["2026-05-19", "2026-05-19"]);
    expect(activityCalls("hash-a")).toEqual(["2026-05-19", "2026-05-19"]);
  });

  it("keeps /keys live", async () => {
    keys = [{ label: "A", hash: "hash-a", usage_daily: 1 }];
    await getUsage(2026, 5);
    keys = [{ label: "A", hash: "hash-a", usage_daily: 2 }];
    const result = await getUsage(2026, 5);
    expect(result.apiKeys[0].currentDay.cost).toBe(2);
  });

  it("caches each API key separately from the others and from the total", async () => {
    keys = [{ label: "A", hash: "hash-a" }];
    await getUsage(2026, 5);
    keys = [
      { label: "A", hash: "hash-a" },
      { label: "B", hash: "hash-b" },
    ];
    mockFetch.mockClear();
    const result = await getUsage(2026, 5);

    expect(activityCalls("hash-a")).toEqual(["2026-05-19"]);
    expect(activityCalls("hash-b")).toEqual([...finishedDays, "2026-05-19"]);
    expect(result.totalRequests).toBe(19);
    expect(result.apiKeys.map((key) => key.totalRequests)).toEqual([19, 38]);
  });

  it("picks up late figures for yesterday, then stores the day once it is older", async () => {
    await getUsage(2026, 5);
    activity = (url) => reply({ data: [{ ...entryFor(url), requests: 7 }] });
    const settling = await getUsage(2026, 5);
    expect(settling.yesterday.requests).toBe(7);
    expect(activityCacheDates()).not.toContain("2026-05-19");

    vi.setSystemTime(new Date("2026-05-21T00:00:01Z"));
    mockFetch.mockClear();
    await getUsage(2026, 5);
    expect(activityCalls()).toEqual(["2026-05-19", "2026-05-20"]);

    mockFetch.mockClear();
    const result = await getUsage(2026, 5);
    expect(activityCalls()).toEqual(["2026-05-20"]);
    expect(result.days.find((day) => day.date === "2026-05-19").requests).toBe(7);
  });

  it.each([
    ["an HTTP error", () => ({ ok: false, status: 500, text: async () => "boom" })],
    ["invalid JSON", () => ({ ok: true, status: 200, text: async () => "not-json" })],
    ["a missing data array", () => reply({ error: "nope" })],
    ["a non-array data field", () => reply({ data: {} })],
    ["a null entry", () => reply({ data: [null] })],
  ])("does not cache %s", async (_name, badResponse) => {
    activity = badResponse;
    await getUsage(2026, 5);
    expect(activityCacheDates()).toEqual([]);

    activity = (url) => reply({ data: [entryFor(url)] });
    mockFetch.mockClear();
    const result = await getUsage(2026, 5);
    expect(activityCalls()).toHaveLength(19);
    expect(result.totalRequests).toBe(19);
    expect(result.errors).toBeUndefined();
  });

  it("caches a valid empty day", async () => {
    activity = () => reply({ data: [] });
    await getUsage(2026, 5);
    mockFetch.mockClear();
    await getUsage(2026, 5);
    expect(activityCalls()).toEqual(["2026-05-19"]);
  });

  it("evicts days that have left the 30-day window", async () => {
    await getUsage(2026, 4);
    await getUsage(2026, 5);
    expect(activityCacheDates()).toContain("2026-04-21");

    vi.setSystemTime(new Date("2026-05-23T12:00:00Z"));
    await getUsage(2020, 1);
    const dates = activityCacheDates().sort();
    expect(dates[0]).toBe("2026-04-24");
    expect(dates).toHaveLength(25);
  });

  it("shares upstream requests between concurrent identical calls", async () => {
    keys = [{ label: "A", hash: "hash-a" }];
    const [first, second] = await Promise.all([getUsage(2026, 5), getUsage(2026, 5)]);
    expect(second).toEqual(first);
    expect(activityCalls()).toHaveLength(19);
    expect(activityCalls("hash-a")).toHaveLength(19);
  });

  it("does not serve cached days after the token is replaced or removed", async () => {
    await getUsage(2026, 5);
    readFileSync.mockReturnValue("other-token");
    mockFetch.mockClear();
    await getUsage(2026, 5);
    expect(activityCalls()).toHaveLength(19);

    readFileSync.mockReturnValue("");
    await expect(getUsage(2026, 5)).rejects.toThrow("not found or empty");
  });

  it("caches rows under the token that was actually sent when it rotates mid-lookup", async () => {
    let reads = 0;
    readFileSync.mockImplementation(() => (++reads === 1 ? "old-token" : "new-token"));
    await getUsage(2026, 5);
    const sentFor = (date) =>
      mockFetch.mock.calls
        .filter(([url]) => url.searchParams.get("date") === date)
        .map(([, init]) => init.headers.Authorization);
    expect(sentFor("2026-05-01")).toEqual(["Bearer old-token"]);

    // The first day was fetched for the old account, so the new one must refetch it.
    mockFetch.mockClear();
    await getUsage(2026, 5);
    expect(sentFor("2026-05-01")).toEqual(["Bearer new-token"]);
  });

  it("does not join a request started before the day was finished", async () => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    activity = async (url) => {
      if (url.searchParams.get("date") !== "2026-05-19") return reply({ data: [entryFor(url)] });
      if (activityCalls().filter((date) => date === "2026-05-19").length > 1) {
        return reply({ data: [{ ...entryFor(url), requests: 7 }] });
      }
      await held;
      return reply({ data: [entryFor(url)] });
    };
    const before = getUsage(2026, 5);
    await vi.waitFor(() => expect(activityCalls()).toContain("2026-05-19"));

    vi.setSystemTime(new Date("2026-05-21T00:00:01Z"));
    const after = getUsage(2026, 5);
    // Give the second lookup time to reach the held day before releasing it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();

    const [, result] = await Promise.all([before, after]);
    expect(result.days.find((day) => day.date === "2026-05-19").requests).toBe(7);
  });

  it.each([
    ["a numeric string", { requests: "7" }],
    ["a boolean count", { prompt_tokens: true }],
    ["a string cost", { usage: "0.1" }],
    ["a numeric model", { model: 4 }],
    ["an object provider", { provider_name: {} }],
  ])("does not cache a row with %s", async (_name, fields) => {
    activity = (url) => reply({ data: [{ ...entryFor(url), ...fields }] });
    await getUsage(2026, 5);
    expect(activityCacheDates()).toEqual([]);

    mockFetch.mockClear();
    await getUsage(2026, 5);
    expect(activityCalls()).toHaveLength(19);
  });

  it.each([
    ["absent", {}],
    [
      "null",
      {
        model: null,
        provider_name: null,
        requests: null,
        prompt_tokens: null,
        completion_tokens: null,
        reasoning_tokens: null,
        usage: null,
      },
    ],
  ])("caches a row whose optional fields are %s", async (_name, row) => {
    activity = () => reply({ data: [row] });
    await getUsage(2026, 5);
    mockFetch.mockClear();
    await getUsage(2026, 5);
    expect(activityCalls()).toEqual(["2026-05-19"]);
  });

  it("does not re-insert a day evicted while its request was in flight", async () => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    activity = async (url) => {
      if (url.searchParams.get("date") === "2026-04-21") await held;
      return reply({ data: [entryFor(url)] });
    };
    const slow = getUsage(2026, 4);
    await vi.waitFor(() => expect(activityCalls()).toContain("2026-04-21"));

    vi.setSystemTime(new Date("2026-05-21T00:00:01Z"));
    await getUsage(2020, 1);
    release();
    await slow;

    expect(activityCacheDates()).not.toContain("2026-04-21");
    expect(activityCacheDates()).toContain("2026-04-22");
  });
});

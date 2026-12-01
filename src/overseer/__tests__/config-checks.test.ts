/**
 * A bad sample rate or DSN warns once at init instead of failing silently. A `NaN` or `""` rate failed every
 * `Math.random() < rate` test and dropped every error; a DSN without a scheme failed to parse inside `fetch` and was retried for ever.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Root from "../index";

type Dropped = { events: number; status: number; reason?: string; eventIds?: string[] };

const KEY = "ck_test";

let fetchMock: ReturnType<typeof vi.fn>;
let warn: ReturnType<typeof vi.spyOn>;
let dropped: Dropped[];

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  dropped = [];
});

afterEach(async () => {
  await Root.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function start(config: Record<string, unknown>): void {
  Root.init({ clientKey: KEY, environment: "production", rateLimit: false, onDropped: (d: Dropped) => dropped.push(d), ...config } as Root.OverseerConfig);
}

/** Events that reached `fetch`, over every request. */
function sentEvents(): number {
  return fetchMock.mock.calls.reduce((n, call) => n + (JSON.parse(String((call[1] as RequestInit).body)).events as unknown[]).length, 0);
}

async function captureErrors(count: number): Promise<number> {
  for (let i = 0; i < count; i++) Root.captureException(new Error(`boom ${i}`));
  await Root.flush();
  return sentEvents();
}

function warnings(): string[] {
  return warn.mock.calls.map((c) => String(c[0]));
}

describe("sampleRate", () => {
  it("NaN keeps all 100 errors and warns once, naming sampleRate", async () => {
    start({ sampleRate: NaN });
    expect(await captureErrors(100)).toBe(100);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("`sampleRate`");
    expect(warnings()[0]).toContain("NaN");
    expect(warnings()[0]).toContain("1 is used instead");
  });

  it.each([
    ["an empty string", ""],
    ["a numeric string", "0.5"],
    ["a rate over 1", 1.5],
    ["a negative rate", -1],
  ])("%s keeps every error and warns once", async (_name, rate) => {
    start({ sampleRate: rate });
    expect(await captureErrors(100)).toBe(100);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("`sampleRate`");
  });

  it("a valid 0 keeps none of 100 and warns nothing", async () => {
    start({ sampleRate: 0 });
    expect(await captureErrors(100)).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it("a valid 0.5 samples as before and warns nothing", async () => {
    vi.spyOn(Math, "random").mockReturnValueOnce(0.2).mockReturnValueOnce(0.7);
    start({ sampleRate: 0.5 });
    expect(await captureErrors(2)).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("undefined is the default and warns nothing", async () => {
    start({ sampleRate: undefined });
    expect(await captureErrors(10)).toBe(10);
    expect(warn).not.toHaveBeenCalled();
  });

  it("debug on does not double the warning", () => {
    start({ sampleRate: NaN, debug: true });
    expect(warnings()).toHaveLength(1);
  });
});

describe("the other rates", () => {
  it("tracesSampleRate, replaysSessionSampleRate and replaysOnErrorSampleRate as NaN use their defaults, one warning each", () => {
    start({ tracesSampleRate: NaN, replaysSessionSampleRate: NaN, replaysOnErrorSampleRate: NaN });
    const client = Root.getClient()!;
    expect(client.getTracesSampleRate()).toBe(0);
    expect(client.getReplaySampleRates()).toEqual({ session: 0, onError: 1 });
    const w = warnings();
    expect(w).toHaveLength(3);
    for (const name of ["tracesSampleRate", "replaysSessionSampleRate", "replaysOnErrorSampleRate"]) {
      expect(w.filter((text) => text.includes(`\`${name}\``))).toHaveLength(1);
    }
  });

  it("messageSampleRate as NaN still follows sampleRate, and warns once", async () => {
    start({ sampleRate: 0, messageSampleRate: NaN });
    Root.captureMessage("hello");
    await Root.flush();
    expect(sentEvents()).toBe(0);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("`messageSampleRate`");
    expect(warnings()[0]).toContain("ignored");
  });

  it("valid values of all four warn nothing", () => {
    start({ tracesSampleRate: 0.2, replaysSessionSampleRate: 0, replaysOnErrorSampleRate: 1, messageSampleRate: 0.1 });
    expect(warn).not.toHaveBeenCalled();
    expect(Root.getClient()!.getTracesSampleRate()).toBe(0.2);
  });
});

describe("dsn", () => {
  async function expectNothingSent(dsn: string): Promise<void> {
    start({ dsn });

    const ids = [Root.captureException(new Error("a")), Root.captureException(new Error("b")), Root.captureMessage("c")];
    expect(ids.every((id) => id !== "")).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(dropped).toEqual(ids.map((id) => ({ events: 1, status: 0, reason: "invalid_dsn", eventIds: [id] })));

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(Root.flush()).resolves.toBe(true);
    await expect(Root.close()).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("`dsn`");
  }

  it("a DSN without a scheme warns once, sends nothing and reports each event as invalid_dsn", async () => {
    await expectNothingSent("www.example.com/api/v1/overseer");
    expect(warnings()[0]).toContain("has no scheme");
  });

  it("a DSN with another scheme behaves the same", async () => {
    await expectNothingSent("ftp://example.com/x");
    expect(warnings()[0]).toContain("has a scheme other than `http:` or `https:`");
  });

  it("captureEvent is reported too", () => {
    start({ dsn: "www.example.com/x" });
    const id = Root.getClient()!.captureEvent({ id: "evt_1", type: "message", message: "m", level: "info", timestamp: new Date().toISOString() } as never);
    expect(id).toBe("evt_1");
    expect(dropped).toEqual([{ events: 1, status: 0, reason: "invalid_dsn", eventIds: ["evt_1"] }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["https://www.example.com/api/v1/overseer", "http://localhost:3000/api/v1/overseer"])("%s warns nothing and sends", async (dsn) => {
    start({ dsn });
    expect(await captureErrors(2)).toBe(2);
    expect(warn).not.toHaveBeenCalled();
    expect(dropped).toEqual([]);
    expect(String(fetchMock.mock.calls[0][0]).startsWith(dsn)).toBe(true);
  });

  it("the default DSN, with a client key, is never checked", async () => {
    start({});
    expect(await captureErrors(1)).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("the warning never holds the query string or a credential", () => {
    for (const dsn of ["www.example.com/api?key=secret-value", "ftp://user:hunter2@example.com/x?key=secret-value", "user:hunter2@example.com/x?key=secret-value"]) {
      warn.mockClear();
      start({ dsn });
      const text = warnings().join("\n");
      expect(warnings()).toHaveLength(1);
      for (const secret of ["secret-value", "key=", "hunter2", "user", "ftp", "example.com", "@"]) expect(text).not.toContain(secret);
    }
  });

  it("debug on does not double the warning", () => {
    start({ dsn: "www.example.com/x", debug: true });
    expect(warnings()).toHaveLength(1);
  });
});

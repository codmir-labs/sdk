/**
 * Sending at page hide and at shutdown, and the server's Retry-After:
 * - an event over the keepalive limit is trimmed and sent, and does not block the events behind it;
 * - the answers to a hide send are reported to `onDropped` as a normal send's are;
 * - a shutdown whose last send fails reports everything still queued;
 * - Retry-After is read as seconds or as an HTTP date, honoured up to one hour, and respected by `flush()` and by a page hide.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OverseerClient } from "../index";
import { KEEPALIVE_MAX_BYTES } from "../keepalive";

const bytesOf = (s: string) => new TextEncoder().encode(s).length;
/** What a browser enforces: a keepalive request is refused when the bodies in flight would pass 64 KiB. */
const BROWSER_LIMIT = 65_536;

type Call = { keepalive: boolean; bytes: number; messages: string[] };
let calls: Call[];
let refusedByBrowser: number;
let inflight: number;
let respond: (call: Call) => Response | Promise<Response>;
let win: EventTarget;
let doc: EventTarget & { visibilityState: string };
let dropped: Array<{ events: number; status: number; reason?: string; eventIds?: string[] }>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
  calls = [];
  dropped = [];
  refusedByBrowser = 0;
  inflight = 0;
  respond = () => new Response("{}", { status: 200 });
  win = new EventTarget();
  doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const raw = String(init.body);
      const keepalive = (init as { keepalive?: boolean }).keepalive === true;
      const bytes = bytesOf(raw);
      if (keepalive) {
        if (inflight + bytes > BROWSER_LIMIT) {
          refusedByBrowser++;
          throw new TypeError("keepalive request over the limit");
        }
        inflight += bytes;
      }
      const call: Call = {
        keepalive,
        bytes,
        messages: (JSON.parse(raw).events as Array<{ event: { message: string } }>).map((e) => e.event.message.slice(0, 8)),
      };
      calls.push(call);
      try {
        return await respond(call);
      } finally {
        if (keepalive) inflight -= bytes;
      }
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function client(extra: Record<string, unknown> = {}) {
  const c = new OverseerClient({
    clientKey: "osk_test",
    environment: "production",
    rateLimit: false,
    onDropped: (info) => dropped.push(info),
    ...extra,
  } as never);
  c.init();
  return c;
}

/** An error with `crumbs` breadcrumbs of about 1 KB each; the message is short. */
function captureWithCrumbs(c: OverseerClient, tag: string, crumbs: number) {
  for (let i = 0; i < crumbs; i++) c.addBreadcrumb({ category: "test", message: `${tag}-${i}:${"b".repeat(1000)}` });
  c.captureException(new Error(`${tag}:short`));
}

const hide = async () => {
  win.dispatchEvent(new Event("pagehide"));
  await vi.advanceTimersByTimeAsync(0);
};

const queueOf = (c: OverseerClient) => (c as unknown as { eventQueue: unknown[] }).eventQueue;

describe("page hide with a lot queued", () => {
  it("never makes the browser refuse a keepalive request; what is not sent stays queued", async () => {
    const c = client({ maxBreadcrumbs: 100 });
    for (let i = 0; i < 10; i++) {
      captureWithCrumbs(c, `e${i}`, 24);
      (c as unknown as { breadcrumbs: unknown[] }).breadcrumbs = [];
      // The queue's own size trigger would send 240 KB before the page hides; this test is about the hide.
      (c as unknown as { queuedBytes: number }).queuedBytes = 0;
    }
    await vi.advanceTimersByTimeAsync(0);
    await hide();
    expect(refusedByBrowser).toBe(0);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((x) => x.keepalive && x.bytes <= KEEPALIVE_MAX_BYTES)).toBe(true);
    const sent = calls.flatMap((x) => x.messages).length;
    expect(sent + queueOf(c).length).toBe(10);
    void c.close();
  });
});

describe("an oversize event at page hide", () => {
  it("goes out trimmed under the keepalive limit, and the event behind it goes out too", async () => {
    const c = client({ maxBreadcrumbs: 200 });
    captureWithCrumbs(c, "big", 105); // about 107 KB
    (c as unknown as { breadcrumbs: unknown[] }).breadcrumbs = [];
    c.captureException(new Error("small:one"));
    await vi.advanceTimersByTimeAsync(0);
    await hide();
    expect(refusedByBrowser).toBe(0);
    expect(calls.every((x) => x.keepalive && x.bytes <= KEEPALIVE_MAX_BYTES)).toBe(true);
    const messages = calls.flatMap((x) => x.messages);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toBe("small:on");
    expect(queueOf(c)).toHaveLength(0);
    expect(dropped).toEqual([]);
    void c.close();
  });

  it("an event that cannot be trimmed to fit is reported as too_large and does not block the queue", async () => {
    const c = client();
    // Clipping cuts only long strings and long arrays, so 1,000 values of 100 characters stay over 60,000 with no breadcrumbs.
    c.captureException(new Error("huge"), { extra: Object.fromEntries(Array.from({ length: 1_000 }, (_, i) => [`k${i}`, "v".repeat(100)])) });
    c.captureException(new Error("after:one"));
    await vi.advanceTimersByTimeAsync(0);
    await hide();
    expect(refusedByBrowser).toBe(0);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({ events: 1, status: 0, reason: "too_large" });
    expect(calls.flatMap((x) => x.messages)).toHaveLength(1);
    expect(queueOf(c)).toHaveLength(0);
    void c.close();
  });
});

describe("the answers to a hide send", () => {
  async function hideWith(answer: Response, extra: Record<string, unknown> = {}) {
    respond = () => answer;
    const c = client(extra);
    c.captureException(new Error("one:event"));
    await vi.advanceTimersByTimeAsync(0);
    await hide();
    await vi.advanceTimersByTimeAsync(0);
    return c;
  }

  it("a 401 is reported once, with its status", async () => {
    const c = await hideWith(new Response("no", { status: 401 }));
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({ events: 1, status: 401 });
    expect(dropped[0].eventIds).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(1);
    void c.close();
  });

  it("a 400 is reported once, with its status", async () => {
    const c = await hideWith(new Response("bad", { status: 400 }));
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({ events: 1, status: 400 });
    void c.close();
  });

  it("a 200 that lists a dropped event reports that event once", async () => {
    const c = await hideWith(
      new Response(JSON.stringify({ droppedEvents: [{ index: 0, reason: "payment_required" }] }), { status: 200 }),
    );
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({ events: 1, status: 200, reason: "payment_required" });
    expect(dropped[0].eventIds).toHaveLength(1);
    void c.close();
  });

  it("a 503 is not reported: the batch is kept and retried", async () => {
    const c = await hideWith(new Response("down", { status: 503 }));
    expect(dropped).toEqual([]);
    respond = () => new Response("{}", { status: 200 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls.length).toBeGreaterThan(1);
    void c.close();
  });
});

describe("shutdown with the network down", () => {
  it("reports every queued event, not only the batch that failed, and empties the queue", async () => {
    respond = () => {
      throw new TypeError("network down");
    };
    const c = client();
    for (let i = 0; i < 150; i++) c.captureException(new Error(`n${i}:x`));
    await c.close();
    expect(dropped.reduce((sum, d) => sum + d.events, 0)).toBe(150);
    expect(dropped.every((d) => d.status === 0 && d.reason === "closed")).toBe(true);
    expect(dropped.flatMap((d) => d.eventIds ?? [])).toHaveLength(150);
    expect(queueOf(c)).toHaveLength(0);
    expect((c as unknown as { pendingBatches: unknown[] }).pendingBatches).toHaveLength(0);
  });
});

describe("Retry-After", () => {
  /** Queues one event, answers the first request with a 429 and the header, and returns the ms until the next request. */
  async function waitFor(header: string | null): Promise<number> {
    let first = true;
    respond = () => {
      if (first) {
        first = false;
        return new Response("slow", { status: 429, ...(header === null ? {} : { headers: { "Retry-After": header } }) });
      }
      return new Response("{}", { status: 200 });
    };
    const c = client();
    c.captureException(new Error("one:event"));
    await vi.advanceTimersByTimeAsync(1000); // the flush timer fires: the 429
    expect(calls).toHaveLength(1);
    const start = Date.now();
    let waited = 0;
    while (calls.length < 2 && waited < 4_000_000) {
      await vi.advanceTimersByTimeAsync(500);
      waited += 500;
    }
    expect(calls).toHaveLength(2);
    void c.close();
    return Date.now() - start;
  }

  const near = (ms: number, target: number) => {
    expect(ms).toBeGreaterThanOrEqual(target - 1000);
    expect(ms).toBeLessThanOrEqual(target + 1000);
  };

  it("a number of seconds: 300 waits 300,000 ms", async () => {
    near(await waitFor("300"), 300_000);
  });

  it("an HTTP date 120 s ahead waits about 120,000 ms", async () => {
    // The 429 is answered at 1 s: the date is 120 s after that.
    const date = new Date(Date.now() + 1000 + 120_000).toUTCString();
    near(await waitFor(date), 120_000);
  });

  it("a date in the past falls back to the backoff", async () => {
    near(await waitFor(new Date(Date.now() - 60_000).toUTCString()), 1000);
  });

  it("a value that cannot be parsed falls back to the backoff", async () => {
    near(await waitFor("soon"), 1000);
  });

  it("more than an hour waits an hour", async () => {
    near(await waitFor("86400"), 3_600_000);
  });

  it("the client's own backoff keeps its cap of 60 s", async () => {
    respond = () => new Response("down", { status: 503 });
    const c = client();
    c.captureException(new Error("one:event"));
    for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(60_000);
    const before = calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls.length).toBeGreaterThan(before);
    void c.close();
  });

  describe("while the server's wait runs", () => {
    async function held() {
      respond = (call) => (call.keepalive || calls.length === 1 ? new Response("slow", { status: 429, headers: { "Retry-After": "300" } }) : new Response("{}", { status: 200 }));
      const c = client();
      c.captureException(new Error("one:event"));
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toHaveLength(1);
      respond = () => new Response("{}", { status: 200 });
      return c;
    }

    it("flush() sends nothing, and says it did not send", async () => {
      const c = await held();
      expect(await c.flush()).toBe(false);
      await vi.advanceTimersByTimeAsync(100_000);
      expect(await c.flush()).toBe(false);
      expect(calls).toHaveLength(1);
      // The wait ends: the retry goes out by itself.
      await vi.advanceTimersByTimeAsync(200_000);
      expect(calls).toHaveLength(2);
      expect(dropped).toEqual([]);
      void c.close();
    });

    it("a page hide sends nothing, reports nothing, and the events go out when the wait ends", async () => {
      const c = await held();
      c.captureException(new Error("two:event"));
      await hide();
      expect(calls).toHaveLength(1);
      expect(dropped).toEqual([]);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(calls.length).toBeGreaterThan(1);
      expect(calls.flatMap((x) => x.messages)).toContain("two:even");
      expect(dropped).toEqual([]);
      void c.close();
    });

    it("close() sends nothing and reports what it still holds as closed", async () => {
      const c = await held();
      expect(await c.close()).toBe(false);
      expect(calls).toHaveLength(1);
      expect(dropped).toHaveLength(1);
      expect(dropped[0]).toMatchObject({ events: 1, status: 0, reason: "closed" });
      expect(queueOf(c)).toHaveLength(0);
    });
  });
});

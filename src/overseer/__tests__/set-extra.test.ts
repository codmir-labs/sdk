/**
 * `setExtra(key, value)` keeps its value for the events captured after it, like `setTag`: inside a request it is the
 * request's own and reaches no other request; outside one it is process-wide. Every value is cleaned by `sanitizeExtra`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installNodeTracingContext, traceServerRequest } from "../../tracing/server";
import * as overseer from "../index";

type Sent = { type: string; message?: string; extra?: Record<string, unknown> };
let sent: Sent[];

beforeEach(() => {
  sent = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/ingest")) {
        for (const wire of (JSON.parse(String(init?.body)) as { events: Array<{ event?: Sent }> }).events) {
          sent.push((wire.event ?? wire) as Sent);
        }
      }
      return new Response("{}", { status: 200 });
    }),
  );
  installNodeTracingContext();
  overseer.init({ dsn: "https://ingest.example.test/api/overseer", clientKey: "osk_test", tracesSampleRate: 1 });
});
afterEach(() => {
  overseer.close();
  vi.unstubAllGlobals();
});

class Barrier {
  private arrived = 0;
  private release!: () => void;
  private readonly open = new Promise<void>((resolve) => (this.release = resolve));
  constructor(private readonly n: number) {}
  wait(): Promise<void> {
    if (++this.arrived === this.n) this.release();
    return this.open;
  }
}

const client = (): overseer.OverseerClient => overseer.getClient() as overseer.OverseerClient;
const serve = <T>(name: string, fn: () => Promise<T>): Promise<T> =>
  traceServerRequest({ method: "GET", route: `/t/${name}`, url: `https://app.test/t/${name}` }, fn);
const eventOf = (message: string): Sent => {
  const events = sent.filter((e) => e.message === message && e.type !== "transaction");
  expect(events, message).toHaveLength(1);
  return events[0];
};

describe("setExtra on an exception", () => {
  it("is carried by the next captured exception", async () => {
    client().setExtra("plan", "pro");
    overseer.captureException(new Error("boom"));
    await overseer.flush();
    expect(eventOf("boom").extra?.plan).toBe("pro");
  });

  it("loses to the per-call extra on a clash, and leaves thrown, conversationId and sessionId in place", async () => {
    client().setExtra("plan", "pro");
    client().setExtra("seats", 3);
    client().setConversationId("conv-1");
    client().setSessionId("sess-1");
    overseer.captureException({ code: 42 }, { extra: { plan: "free" } });
    await overseer.flush();
    const extra = eventOf("Object captured with keys: code").extra;
    expect(extra?.plan).toBe("free");
    expect(extra?.seats).toBe(3);
    expect(extra?.thrown).toEqual({ code: 42 });
    expect(extra?.conversationId).toBe("conv-1");
    expect(extra?.sessionId).toBe("sess-1");
  });
});

describe("setExtra on a message", () => {
  it("is carried by the next captured message", async () => {
    client().setExtra("plan", "pro");
    overseer.captureMessage("hello");
    await overseer.flush();
    expect(eventOf("hello").extra).toEqual({ plan: "pro" });
  });

  it("leaves a message with no `extra` key when none are set", async () => {
    overseer.captureMessage("plain");
    await overseer.flush();
    expect("extra" in eventOf("plain")).toBe(false);
  });
});

describe("setExtra is cleaned like any extra", () => {
  it("cuts a request-like value and a secret-named key, keeps the rest", async () => {
    client().setExtra("req", { method: "POST", headers: { authorization: "Bearer abc" } });
    client().setExtra("session", { method: "POST", headers: { cookie: "sid=1" }, url: "/x" });
    client().setExtra("password", "hunter2");
    client().setExtra("nested", { ok: 1, token: "abc", body: "raw" });
    overseer.captureMessage("clean");
    overseer.captureException(new Error("clean-err"));
    await overseer.flush();
    for (const extra of [eventOf("clean").extra, eventOf("clean-err").extra]) {
      expect(extra).toMatchObject({ nested: { ok: 1 } });
      expect(extra).not.toHaveProperty("req");
      expect(extra).not.toHaveProperty("session");
      expect(extra).not.toHaveProperty("password");
      expect(JSON.stringify(extra)).not.toMatch(/hunter2|Bearer|sid=1|raw/);
    }
  });
});

describe("setExtra inside a request", () => {
  it("reaches that request's events only", async () => {
    const barrier = new Barrier(2);
    await Promise.all([
      serve("a", async () => {
        client().setExtra("tenant", "acme");
        await barrier.wait();
        overseer.captureMessage("a:msg");
        overseer.captureException(new Error("a:err"));
      }),
      serve("b", async () => {
        await barrier.wait();
        overseer.captureMessage("b:msg");
        overseer.captureException(new Error("b:err"));
      }),
    ]);
    overseer.captureMessage("outside");
    await overseer.flush();
    expect(eventOf("a:msg").extra).toEqual({ tenant: "acme" });
    expect(eventOf("a:err").extra?.tenant).toBe("acme");
    expect("extra" in eventOf("b:msg")).toBe(false);
    expect(eventOf("b:err").extra).not.toHaveProperty("tenant");
    expect("extra" in eventOf("outside")).toBe(false);
  });

  it("sees the client-wide extras, and its own value wins on a clash", async () => {
    client().setExtra("plan", "pro");
    client().setExtra("region", "eu");
    await serve("c", async () => {
      client().setExtra("plan", "trial");
      overseer.captureMessage("c:msg");
      overseer.captureException(new Error("c:err"));
    });
    overseer.captureMessage("after");
    await overseer.flush();
    expect(eventOf("c:msg").extra).toEqual({ plan: "trial", region: "eu" });
    expect(eventOf("c:err").extra).toMatchObject({ plan: "trial", region: "eu" });
    expect(eventOf("after").extra).toEqual({ plan: "pro", region: "eu" });
  });
});

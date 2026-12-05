/**
 * A batch whose keepalive send at page hide failed for a reason a retry could cure is put back, and is sent again by
 * itself after the retry backoff (and the server's Retry-After), as after a failed normal send, without a new event.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OverseerClient } from "../index";

type Call = { keepalive: boolean; messages: string[] };
let calls: Call[];
let respond: (call: Call) => Response | Promise<Response>;
let win: EventTarget;

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  respond = () => new Response("{}", { status: 200 });
  win = new EventTarget();
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const raw = String(init.body);
      const call: Call = {
        keepalive: (init as { keepalive?: boolean }).keepalive === true,
        messages: (JSON.parse(raw).events as Array<{ event: { message: string } }>).map((e) => e.event.message.slice(0, 8)),
      };
      calls.push(call);
      return respond(call);
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function client() {
  const c = new OverseerClient({ clientKey: "osk_test", environment: "production", rateLimit: false });
  c.init();
  return c;
}

async function capture(c: OverseerClient, tag: string) {
  c.captureException(new Error(`${tag}:eeeeeeee`));
  await vi.advanceTimersByTimeAsync(0);
}

async function hide() {
  win.dispatchEvent(new Event("pagehide"));
  await vi.advanceTimersByTimeAsync(0);
}

const unavailable = () => new Response("down", { status: 503 });

describe("a batch put back at page hide", () => {
  it("is sent again after the backoff, which grows with each failed try, with no new event", async () => {
    const c = client();
    respond = unavailable;
    await capture(c, "first");
    await hide();
    expect(calls).toHaveLength(1);
    expect(calls[0].keepalive).toBe(true);

    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ keepalive: false, messages: ["first:ee"] });

    // It failed again: the second wait is longer than the first.
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(3);

    respond = () => new Response("{}", { status: 200 });
    await vi.advanceTimersByTimeAsync(4000);
    expect(calls).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(4);
    c.close();
  });

  it("waits for the server's Retry-After when it is longer than the backoff", async () => {
    const c = client();
    respond = () => new Response("slow down", { status: 429, headers: { "Retry-After": "30" } });
    await capture(c, "first");
    await hide();
    expect(calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls).toHaveLength(1);
    respond = () => new Response("{}", { status: 200 });
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    expect(calls[1].messages).toEqual(["first:ee"]);
    c.close();
  });

  it("is sent again after a network error, after the backoff", async () => {
    const c = client();
    respond = () => {
      throw new TypeError("network down");
    };
    await capture(c, "first");
    await hide();
    expect(calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);

    // The second wait is longer.
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls).toHaveLength(2);
    respond = () => new Response("{}", { status: 200 });
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(3);
    c.close();
  });

  it("is not sent again once refused() has ended it", async () => {
    const c = client();
    // "doomed" is answered 503 every time; "other" is answered 200, which shows the server takes other requests.
    respond = (call) => (call.messages.includes("doomed:e") ? unavailable() : new Response("{}", { status: 200 }));
    await capture(c, "doomed");
    for (let i = 0; i < 6; i++) {
      await hide();
      await capture(c, `other${i}`);
    }
    await hide();
    const doomed = () => calls.filter((x) => x.messages.includes("doomed:e")).length;
    const tries = doomed();
    expect(tries).toBeGreaterThanOrEqual(5);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(doomed()).toBe(tries);
    c.close();
  });
});

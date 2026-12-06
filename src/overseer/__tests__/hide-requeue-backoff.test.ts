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

  it("is retried once, not once per batch, when two batches fail at the same hide", async () => {
    const c = client();
    // Two keepalive sends are in flight together (the page hides twice in a row), and the server answers both 503.
    const answers: Array<() => void> = [];
    respond = () => new Promise<Response>((resolve) => answers.push(() => resolve(unavailable())));
    await capture(c, "first");
    await hide();
    await capture(c, "second");
    await hide();
    expect(calls.map((x) => x.keepalive)).toEqual([true, true]);
    for (const answer of answers) answer();
    await vi.advanceTimersByTimeAsync(0);
    respond = unavailable;

    // One retry at the first backoff step, and one at each later step (1 s, 2 s, 4 s): never two sends together.
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(3999);
    expect(calls).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(5);

    // Once the server takes them, both batches go out, and nothing is sent again.
    respond = () => new Response("{}", { status: 200 });
    await vi.advanceTimersByTimeAsync(8000);
    expect(calls.slice(2).flatMap((x) => x.messages)).toEqual(expect.arrayContaining(["first:ee", "second:e"]));
    const done = calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(done);
    c.close();
  });

  it("sends the events queued behind a batch that refused() ended after 1 s, not after the Retry-After", async () => {
    const c = client();
    let doomedTries = 0;
    let finish: (() => void) | null = null;
    respond = (call) => {
      if (!call.messages.includes("doomed:e")) return new Response("{}", { status: 200 });
      doomedTries++;
      // Only the fifth carries a Retry-After: a wait the server asked for holds back every later page hide.
      const answer = new Response("down", { status: 503, ...(doomedTries === 5 ? { headers: { "Retry-After": "30" } } : {}) });
      // The fifth answer arrives late, and ends the batch.
      if (doomedTries === 5) return new Promise<Response>((resolve) => (finish = () => resolve(answer)));
      return answer;
    };
    await capture(c, "doomed");
    for (let i = 0; i < 5; i++) {
      await hide();
      await capture(c, `other${i}`);
    }
    expect(doomedTries).toBe(5);
    // While the fifth send is unanswered the retry waiting from the earlier failures comes due, finds nothing to send,
    // and leaves no retry waiting.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(doomedTries).toBe(5);
    const before = calls.length;
    await capture(c, "late");
    finish!();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(before);

    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.slice(before).flatMap((x) => x.messages)).toContain("late:eee");
    expect(calls.slice(before).every((x) => !x.messages.includes("doomed:e"))).toBe(true);
    c.close();
  });
  it("keeps a batch the server found too large, whole and unreported, for the normal send to cut", async () => {
    const dropped: unknown[] = [];
    const c = new OverseerClient({
      clientKey: "osk_test",
      environment: "production",
      rateLimit: false,
      onDropped: (info: unknown) => dropped.push(info),
    } as never);
    c.init();
    // The server takes no batch of two: a page-hide send is answered 413, and so is a normal send of both events.
    respond = (call) => (call.messages.length > 1 ? new Response("too large", { status: 413 }) : new Response("{}", { status: 200 }));
    await capture(c, "first");
    await capture(c, "second");
    await hide();
    expect(calls).toHaveLength(1);
    expect(calls[0].keepalive).toBe(true);
    expect(calls[0].messages).toEqual(["first:ee", "second:e"]);
    expect(dropped).toEqual([]);

    await vi.advanceTimersByTimeAsync(10_000);
    const after = calls.slice(1);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((x) => !x.keepalive)).toBe(true);
    expect(after.flatMap((x) => x.messages)).toEqual(expect.arrayContaining(["first:ee", "second:e"]));
    expect(after.some((x) => x.messages.length === 1)).toBe(true);
    expect(dropped).toEqual([]);
    c.close();
  });

  it("replaces a shorter retry that is already scheduled with the wait the page-hide answer asks for", async () => {
    const c = client();
    // A normal send fails with no Retry-After: a retry is due in about 1 s.
    respond = () => new Response("down", { status: 500 });
    await capture(c, "first");
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(1);
    expect(calls[0].keepalive).toBe(false);

    // A page hide before it is due is answered 429 with a Retry-After of 120 s.
    await capture(c, "second");
    respond = () => new Response("slow down", { status: 429, headers: { "Retry-After": "120" } });
    await hide();
    const before = calls.length;
    expect(calls[before - 1].keepalive).toBe(true);

    respond = () => new Response("{}", { status: 200 });
    await vi.advanceTimersByTimeAsync(119_000);
    expect(calls).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.length).toBeGreaterThan(before);
    expect(calls.slice(before).every((x) => !x.keepalive)).toBe(true);
    c.close();
  });
});

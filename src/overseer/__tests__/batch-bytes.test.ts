/**
 * A request body over the ingest cap (256 KB) is refused whole with 413. Batches are therefore cut by bytes as well
 * as by count, one oversized event is trimmed, and a 413 splits the batch instead of dropping it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OverseerClient } from "../index";
import { MAX_BATCH_BYTES, MAX_CLIPPED_STRING_CHARS, MAX_MESSAGE_CHARS, fitEventToBytes, toWireEvent } from "../transport";

const SERVER_CAP = 262_144;

let bodies: string[];
let answer413: (body: string) => boolean;
const bytesOf = (s: string) => new TextEncoder().encode(s).length;
const sentMessages = () => bodies.flatMap((b) => (JSON.parse(b).events as Array<{ message: string }>).map((e) => e.message));

beforeEach(() => {
  vi.useFakeTimers();
  bodies = [];
  answer413 = (body) => bytesOf(body) > SERVER_CAP;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const body = String(init.body);
      bodies.push(body);
      return new Response(JSON.stringify({ received: true }), { status: answer413(body) ? 413 : 200 });
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function client(onDropped = vi.fn(), maxBreadcrumbs?: number) {
  const c = new OverseerClient({ clientKey: "osk_test", environment: "production", onDropped, rateLimit: false, maxBreadcrumbs });
  c.init();
  return { c, onDropped };
}

/** Fills the breadcrumb buffer with `count` crumbs of `size` characters each. */
function crumbs(c: OverseerClient, count: number, size: number, char = "x") {
  for (let i = 0; i < count; i++) c.addBreadcrumb({ type: "log", message: `${i}:`.padEnd(size, char) });
}

describe("batches are cut by bytes", () => {
  it("sends 100 events of about 20 KB in requests under the cap, none dropped", async () => {
    const { c, onDropped } = client();
    crumbs(c, 10, 2000);
    for (let i = 0; i < 100; i++) c.captureMessage(`event-${i}`);
    expect(await c.flush()).toBe(true);

    expect(sentMessages().sort()).toEqual(Array.from({ length: 100 }, (_, i) => `event-${i}`).sort());
    expect(bodies.length).toBeGreaterThan(1);
    for (const b of bodies) expect(bytesOf(b)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(onDropped).not.toHaveBeenCalled();
  });

  it("counts bytes, not characters: 20 KB of é per event stays under the cap", async () => {
    const { c, onDropped } = client();
    for (let i = 0; i < 30; i++) c.captureMessage(`${i}:`.padEnd(20_000, "é"));
    expect(await c.flush()).toBe(true);

    expect(sentMessages()).toHaveLength(30);
    for (const b of bodies) {
      expect(bytesOf(b)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
      expect(b.length).toBeLessThan(bytesOf(b));
    }
    expect(onDropped).not.toHaveBeenCalled();
  });

  it("keeps small events in one request", async () => {
    const { c } = client();
    for (let i = 0; i < 3; i++) c.captureMessage(`small-${i}`);
    expect(await c.flush()).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0]).events).toHaveLength(3);
  });
});

/** 10,000 keys of 100 characters each: no clipping of a string or an array makes this fit. */
const unfittableExtra = () => Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`k${i}`, "v".repeat(100)]));

describe("one event over the cap", () => {
  it("is sent with its oldest breadcrumbs cut, newest kept, and the caller's object untouched", async () => {
    const onDropped = vi.fn();
    const held: Array<{ breadcrumbs?: unknown[] }> = [];
    const c = new OverseerClient({
      clientKey: "osk_test",
      onDropped,
      beforeSend: (e) => {
        held.push(e as { breadcrumbs?: unknown[] });
        return e;
      },
    });
    c.init();
    crumbs(c, 20, 15000); // about 300 KB
    c.captureMessage("big");
    expect(await c.flush()).toBe(true);

    expect(bodies).toHaveLength(1);
    expect(bytesOf(bodies[0])).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    const [sent] = JSON.parse(bodies[0]).events;
    expect(sent.breadcrumbs.length).toBeGreaterThan(0);
    expect(sent.breadcrumbs.length).toBeLessThan(20);
    expect(sent.breadcrumbs.at(-1).message.startsWith("19:")).toBe(true);
    expect(held[0].breadcrumbs).toHaveLength(20);
    expect(onDropped).not.toHaveBeenCalled();
  });

  it("is dropped as too_large, never sent, when it cannot fit even clipped and without breadcrumbs", async () => {
    const { c, onDropped } = client();
    c.captureException(new Error("boom"), { extra: unfittableExtra() });
    expect(await c.flush()).toBe(true);

    expect(bodies).toHaveLength(0);
    expect(onDropped).toHaveBeenCalledTimes(1);
    expect(onDropped.mock.calls[0][0]).toMatchObject({ events: 1, reason: "too_large" });
  });

  it("does not hold back the events behind it", async () => {
    const { c, onDropped } = client();
    c.captureException(new Error("boom"), { extra: unfittableExtra() });
    c.captureMessage("fine");
    expect(await c.flush()).toBe(true);
    expect(sentMessages()).toEqual(["fine"]);
    expect(onDropped).toHaveBeenCalledTimes(1);
  });

  it("halves a batch the server refuses and gets every event through", async () => {
    answer413 = (body) => (JSON.parse(body).events as unknown[]).length > 10;
    const { c, onDropped } = client();
    for (let i = 0; i < 100; i++) c.captureMessage(`event-${i}`);
    expect(await c.flush()).toBe(true);

    const got = sentMessages();
    expect(new Set(got).size).toBe(100);
    expect(onDropped).not.toHaveBeenCalled();
  });

  it("trims a single refused event once, then drops it if refused again", async () => {
    answer413 = () => true;
    const { c, onDropped } = client();
    crumbs(c, 10, 100);
    c.captureMessage("stubborn");
    expect(await c.flush()).toBe(true);

    expect(bodies).toHaveLength(2);
    expect(JSON.parse(bodies[1]).events[0].breadcrumbs.length).toBeLessThan(10);
    expect(onDropped).toHaveBeenCalledTimes(1);
    expect(onDropped.mock.calls[0][0]).toMatchObject({ events: 1, status: 413, reason: "too_large" });
  });

  it("sends a single refused event again when the trimmed copy is accepted", async () => {
    let first = true;
    answer413 = () => (first ? !(first = false) : false);
    const { c, onDropped } = client();
    crumbs(c, 10, 100);
    c.captureMessage("once");
    expect(await c.flush()).toBe(true);

    expect(bodies).toHaveLength(2);
    expect(JSON.parse(bodies[1]).events[0].message).toBe("once");
    expect(onDropped).not.toHaveBeenCalled();
  });
});

describe("one large value is clipped, not the whole event dropped", () => {
  type Sent = { event: { message: string; exception: { value: string }; extra: Record<string, unknown>; breadcrumbs: unknown[] } };
  const sent = (): Sent[] => bodies.flatMap((b) => JSON.parse(b).events as Sent[]);

  it("sends an error with a 300 KB message in one request, clipped to 8,000 characters, with its breadcrumbs", async () => {
    const { c, onDropped } = client();
    crumbs(c, 5, 100);
    c.captureException(new Error("m".repeat(300_000)));
    expect(await c.flush()).toBe(true);

    expect(bodies).toHaveLength(1);
    expect(bytesOf(bodies[0])).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    const [{ event }] = sent();
    expect(event.message).toBe(`${"m".repeat(8000)}…[clipped 292000 chars]`);
    expect(event.exception.value).toBe(`${"m".repeat(8000)}…[clipped 292000 chars]`);
    expect(event.breadcrumbs).toHaveLength(5);
    expect(onDropped).not.toHaveBeenCalled();
  });

  it("sends an error with a 300 KB string in extra clipped to 2,000 characters, and leaves a small extra alone", async () => {
    const { c, onDropped } = client();
    c.captureException(new Error("boom"), { extra: { page: "<html>".padEnd(300_000, "h"), orderId: "ord_123" } });
    expect(await c.flush()).toBe(true);

    expect(bodies).toHaveLength(1);
    const [{ event }] = sent();
    expect(event.extra.page).toBe(`${"<html>".padEnd(2000, "h")}…[clipped 298000 chars]`);
    expect(event.extra.orderId).toBe("ord_123");
    expect(event.message).toBe("boom");
    expect(onDropped).not.toHaveBeenCalled();
  });

  it("sends an array of 10,000 items in extra as 100 items and a note", async () => {
    const { c, onDropped } = client();
    c.captureException(new Error("boom"), { extra: { rows: Array.from({ length: 10_000 }, (_, i) => `row-${i}-`.padEnd(40, "r")) } });
    expect(await c.flush()).toBe(true);

    expect(bodies).toHaveLength(1);
    const rows = sent()[0].event.extra.rows as string[];
    expect(rows).toHaveLength(101);
    expect(rows[0].startsWith("row-0-")).toBe(true);
    expect(rows[99].startsWith("row-99-")).toBe(true);
    expect(rows[100]).toBe("…[clipped 9900 items]");
    expect(onDropped).not.toHaveBeenCalled();
  });

  it("sends an event that fits as it was: the same bytes and no note", async () => {
    const { c } = client();
    crumbs(c, 3, 100);
    c.captureException(new Error("small"), { extra: { text: "t".repeat(5000), rows: Array.from({ length: 300 }, (_, i) => i) } });
    expect(await c.flush()).toBe(true);

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain("\u2026[clip" + "ped");
    const [{ event }] = sent();
    expect(event.extra.text).toBe("t".repeat(5000));
    expect(event.extra.rows).toHaveLength(300);
    expect(event.breadcrumbs).toHaveLength(3);
  });

  it("sends an error with one 400,000-character string in extra clipped, with all 30 of its breadcrumbs", async () => {
    const { c, onDropped } = client(vi.fn(), 30);
    crumbs(c, 30, 50);
    c.captureException(new Error("boom"), { extra: { page: "p".repeat(400_000) } });
    expect(await c.flush()).toBe(true);

    expect(bodies).toHaveLength(1);
    expect(bytesOf(bodies[0])).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    const [{ event }] = sent();
    expect(event.extra.page).toBe(`${"p".repeat(2000)}…[clipped 398000 chars]`);
    expect(event.breadcrumbs).toHaveLength(30);
    expect(onDropped).not.toHaveBeenCalled();
  });

  it("does not end a clipped string with half a surrogate pair, and sends valid UTF-8", async () => {
    const { c } = client();
    const text = "a".repeat(MAX_CLIPPED_STRING_CHARS - 1) + "😀" + "b".repeat(10);
    c.captureException(new Error("boom"), { extra: { text, pad: "p".repeat(300_000) } });
    expect(await c.flush()).toBe(true);

    const value = sent()[0].event.extra.text as string;
    const kept = value.slice(0, value.indexOf("…[clipped"));
    expect(kept).toBe("a".repeat(MAX_CLIPPED_STRING_CHARS - 1));
    expect(value).toBe(`${kept}…[clipped 12 chars]`);
    expect(new TextDecoder().decode(new TextEncoder().encode(value))).not.toContain("\uFFFD");
  });

  it("drops an event that cannot fit even clipped, once, as too_large", async () => {
    const { c, onDropped } = client();
    c.captureException(new Error("boom"), { extra: unfittableExtra() });
    expect(await c.flush()).toBe(true);

    expect(bodies).toHaveLength(0);
    expect(onDropped).toHaveBeenCalledTimes(1);
    expect(onDropped.mock.calls[0][0]).toMatchObject({ events: 1, reason: "too_large" });
  });
});

describe("fitEventToBytes", () => {
  const wire = (e: object) => bytesOf(JSON.stringify(toWireEvent(e as { type: string })));
  const crumb = (i: number) => ({ type: "log", message: `${i}:`.padEnd(2000, "c") });
  const make = (patch: Record<string, unknown> = {}) => ({
    id: "e1",
    type: "error",
    timestamp: "2026-01-01T00:00:00.000Z",
    level: "error",
    message: "boom",
    exception: { type: "Error", value: "boom" },
    breadcrumbs: [crumb(0), crumb(1), crumb(2)],
    ...patch,
  });

  it("returns an event that fits as the same object", () => {
    const event = make();
    expect(fitEventToBytes(event, wire(event))).toBe(event);
  });

  it("clips the message before it drops a breadcrumb, and does not change the caller's event", () => {
    const long = "x".repeat(50_000);
    const event = make({ message: long, exception: { type: "Error", value: long } });
    const budget = wire(make()) + 8100 * 3 + 200; // room for the clipped message in its three places, not for the long one
    const fitted = fitEventToBytes(event, budget) as ReturnType<typeof make>;
    expect(fitted.breadcrumbs).toHaveLength(3);
    expect(fitted.message).toBe(`${"x".repeat(8000)}…[clipped 42000 chars]`);
    expect(fitted.exception.value).toBe(fitted.message);
    expect(event.message).toBe(long);
    expect(event.exception.value).toBe(long);
  });

  it("drops breadcrumbs, oldest first, before it clips extra", () => {
    const text = "t".repeat(10_000);
    const event = make({ extra: { text } });
    const budget = wire(make({ breadcrumbs: [crumb(2)] })) + 10_100;
    const fitted = fitEventToBytes(event, budget) as ReturnType<typeof make> & { extra: { text: string } };
    expect(fitted.breadcrumbs).toEqual([crumb(2)]);
    expect(fitted.extra.text).toBe(text);
  });

  it("keeps every breadcrumb when clipping one large extra value is enough", () => {
    const event = make({ breadcrumbs: Array.from({ length: 30 }, (_, i) => crumb(i)), extra: { text: "t".repeat(400_000) } });
    const fitted = fitEventToBytes(event, MAX_BATCH_BYTES) as ReturnType<typeof make> & { extra: { text: string } };
    expect(fitted.breadcrumbs).toEqual(event.breadcrumbs);
    expect(fitted.extra.text).toBe(`${"t".repeat(2000)}…[clipped 398000 chars]`);
    expect(wire(fitted)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
  });

  it("drops only the oldest breadcrumbs, and leaves a small extra as it is, when breadcrumbs make the event large", () => {
    const extra = { text: "t".repeat(1500), count: 3 };
    const event = make({ breadcrumbs: Array.from({ length: 30 }, (_, i) => crumb(i)), extra });
    const budget = wire(make({ breadcrumbs: Array.from({ length: 10 }, (_, i) => crumb(20 + i)), extra }));
    const fitted = fitEventToBytes(event, budget) as ReturnType<typeof make> & { extra: unknown };
    expect(fitted.breadcrumbs).toEqual(Array.from({ length: 10 }, (_, i) => crumb(20 + i)));
    expect(fitted.extra).toEqual(extra);
  });

  it("returns an event that fits as it is, with a message longer than the clip limit kept whole", () => {
    const event = make({ message: "m".repeat(MAX_MESSAGE_CHARS + 500), extra: { text: "t".repeat(5000) } });
    const fitted = fitEventToBytes(event, wire(event)) as ReturnType<typeof make>;
    expect(fitted).toBe(event);
    expect(fitted.message).toHaveLength(MAX_MESSAGE_CHARS + 500);
  });

  it("clips the value of an exception cause, with a note, when the event is over budget", () => {
    const event = make({ exception: { type: "Error", value: "short", causes: [{ type: "Error", value: "c".repeat(20_000) }] } });
    const fitted = fitEventToBytes(event, 16_000) as ReturnType<typeof make> & { exception: { value: string; causes: Array<{ value: string }> } };
    expect(fitted.exception.value).toBe("short");
    expect(fitted.exception.causes[0].value).toBe(`${"c".repeat(MAX_MESSAGE_CHARS)}…[clipped 12000 chars]`);
    expect(fitted.breadcrumbs).toHaveLength(3);
  });

  it("clips extra and app contexts, then drops breadcrumbs only as far as still needed, and keeps the platform's contexts as they are", () => {
    const event = make({
      extra: { nested: { deep: ["a".repeat(5000)] }, count: 3 },
      contexts: { app: { blob: "b".repeat(100_000) }, browser: { name: "z".repeat(3000) } },
    });
    const fitted = fitEventToBytes(event, 10_000) as unknown as {
      extra: { nested: { deep: string[] }; count: number };
      contexts: { app: { blob: string }; browser: { name: string } };
      breadcrumbs: unknown[];
    };
    expect(fitted.breadcrumbs).toEqual([crumb(2)]);
    expect(fitted.extra.nested.deep[0]).toBe(`${"a".repeat(2000)}…[clipped 3000 chars]`);
    expect(fitted.extra.count).toBe(3);
    expect(fitted.contexts.app.blob).toBe(`${"b".repeat(2000)}…[clipped 98000 chars]`);
    expect(fitted.contexts.browser.name).toBe("z".repeat(3000));
    expect((event.extra as { nested: { deep: string[] } }).nested.deep[0]).toHaveLength(5000);
    expect((event.contexts as { app: { blob: string } }).app.blob).toHaveLength(100_000);
  });

  it("returns null when clipping cannot make it fit", () => {
    const event = make({ extra: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, "v".repeat(100)])) });
    expect(fitEventToBytes(event, 100_000)).toBeNull();
  });
});

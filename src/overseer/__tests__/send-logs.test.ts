/**
 * `captureLog` with `sendLogs: true`: each call queues one `type: "log"` line on the same transport, queue, retry and batches
 * as errors. Every line these tests make is parsed with a copy of the platform's log schema.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { OverseerClient } from "../index";
import { MAX_QUEUED_LOGS, MAX_QUEUE_BYTES, MAX_QUEUE_SIZE } from "../transport";

// Copied from the platform's log line schema (`LogEventSchema`). Keep in sync by hand. It is strict on purpose: the SDK
// sends these fields and no others, as bytes are billed.
const LogEventSchema = z
  .object({
    type: z.literal("log"),
    event_id: z.string().min(1).max(64),
    timestamp: z.string().datetime({ offset: true }),
    level: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]),
    body: z.string().max(32_768),
    attributes: z
      .record(z.string().min(1).max(128), z.unknown())
      .refine((v) => Object.keys(v).length <= 64, "at most 64 attributes")
      .optional(),
    trace_id: z.string().regex(/^[0-9a-f]{32}$/).optional(),
    span_id: z.string().regex(/^[0-9a-f]{16}$/).optional(),
    service: z.string().max(64).optional(),
    release: z.string().max(64).optional(),
    environment: z.string().max(32).optional(),
  })
  .strict()
  .refine((v) => !v.span_id || !!v.trace_id, "span_id needs trace_id");

type Call = { url: string; headers: Record<string, string>; body: any; keepalive: boolean };
let calls: Call[];
let respond: (call: Call) => Response | Promise<Response>;
let win: EventTarget;
const ok = () => new Response(JSON.stringify({ received: true }), { status: 200 });
const down = () => new Response("down", { status: 503 });
const DSN = "https://ingest.example.test/api/overseer";
const wireOf = (list: Call[] = calls): any[] => list.flatMap((c) => c.body.events);
const logsOf = (list: Call[] = calls): any[] => wireOf(list).filter((e) => e.type === "log");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-16T10:00:00.000Z"));
  calls = [];
  respond = () => ok();
  win = new EventTarget();
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const call: Call = {
        url: String(url),
        headers: { ...(init?.headers as Record<string, string>) },
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        keepalive: (init as { keepalive?: boolean }).keepalive === true,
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

function client(extra: Record<string, unknown> = {}) {
  const onDropped = vi.fn();
  const c = new OverseerClient({ dsn: DSN, clientKey: "osk_test", rateLimit: false, onDropped, sendLogs: true, ...extra } as any);
  c.init();
  return { c, onDropped };
}

/** Sends what is queued and returns the log lines of the requests it made. */
async function sent(c: OverseerClient): Promise<any[]> {
  const before = calls.length;
  await c.flush();
  return logsOf(calls.slice(before));
}

async function oneLine(attributes?: Record<string, unknown>, message = "m", level?: any, extra: Record<string, unknown> = {}): Promise<any> {
  const { c } = client(extra);
  c.captureLog(message, { level, attributes });
  const lines = await sent(c);
  c.close();
  expect(lines).toHaveLength(1);
  return lines[0];
}

const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe("(a) the flag", () => {
  it.each([undefined, false, "true", 1, 0, null])("sendLogs %j: nothing is queued, sent or reported", async (flag) => {
    const { c, onDropped } = client({ sendLogs: flag });
    expect(c.captureLog("hello", { level: "error", attributes: { a: 1 } })).toBe("");
    await c.flush();
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(0);
    expect(onDropped).not.toHaveBeenCalled();
    c.close();
  });

  it("enabled: false with sendLogs on queues nothing", async () => {
    const { c, onDropped } = client({ enabled: false });
    expect(c.captureLog("hello")).toBe("");
    await c.flush();
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(0);
    expect(onDropped).not.toHaveBeenCalled();
    c.close();
  });

  it("a closed client queues nothing", async () => {
    const { c, onDropped } = client();
    c.close();
    expect(c.captureLog("late")).toBe("");
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(0);
    expect(onDropped).not.toHaveBeenCalled();
  });
});

describe("(b) the line", () => {
  it("is one flat line with the fields of the schema, on the same URL and key as errors, with unique ids", async () => {
    const { c } = client({ service: "api", environment: "production", release: "1.2.3" });
    const a = c.captureLog("order paid", { level: "warn", attributes: { orderId: "o_1", items: 3, nested: { ok: true } } });
    const b = c.captureLog("second");
    c.captureException(new Error("boom"));
    await c.flush();
    expect(a).not.toBe("");
    expect(a).not.toBe(b);
    expect(calls).toHaveLength(1);
    expect(logsOf()).toEqual([
      {
        type: "log",
        event_id: a,
        timestamp: "2026-12-16T10:00:00.000Z",
        level: "warn",
        body: "order paid",
        attributes: { orderId: "o_1", items: 3, nested: { ok: true } },
        service: "api",
        environment: "production",
        release: "1.2.3",
      },
      { type: "log", event_id: b, timestamp: "2026-12-16T10:00:00.000Z", level: "info", body: "second", service: "api", environment: "production", release: "1.2.3" },
    ]);
    const error = wireOf().find((e) => e.type === "error");
    expect(error).toBeDefined();
    expect(calls[0].url).toBe(`${DSN}/ingest`);
    expect(calls[0].headers["x-overseer-key"]).toBe("osk_test");
    c.close();
  });

  it("carries the trace of the active span, both ids, and none outside one", async () => {
    const { startSpan } = await import("../../tracing/index");
    const { c } = client();
    c.captureLog("outside");
    startSpan({ name: "work", op: "task" }, () => {
      c.captureLog("inside");
    });
    const lines = await sent(c);
    expect(lines[0]).not.toHaveProperty("trace_id");
    expect(lines[0]).not.toHaveProperty("span_id");
    expect(lines[1].trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(lines[1].span_id).toMatch(/^[0-9a-f]{16}$/);
    c.close();
  });

  it("a trace id the server would refuse (upper case) is left off, with its span id", async () => {
    const { getActiveSpan, startSpan } = await import("../../tracing/index");
    const { c } = client();
    startSpan({ name: "work", op: "task" }, () => {
      (getActiveSpan() as any).traceId = "A".repeat(32);
      c.captureLog("upper case");
      (getActiveSpan() as any).traceId = "0".repeat(32);
      c.captureLog("all zero");
    });
    const lines = await sent(c);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).not.toHaveProperty("trace_id");
      expect(line).not.toHaveProperty("span_id");
      expect(LogEventSchema.safeParse(line).success).toBe(true);
    }
    c.close();
  });
});

describe("(c) the schema", () => {
  it("accepts every line these tests make, and refuses a level of warning", async () => {
    const { c } = client({ service: "api" });
    const long = "z".repeat(40_000);
    c.captureLog("plain");
    c.captureLog(long, { level: "fatal", attributes: { [long]: long, list: Array.from({ length: 300 }, () => long), big: 10n ** 30n, deep: { a: { b: { c: { d: { e: { f: 1 } } } } } } } });
    c.captureLog("w", { level: "warning" });
    for (const level of ["trace", "debug", "info", "warn", "error", "fatal"] as const) c.captureLog("x", { level });
    const lines = await sent(c);
    expect(lines).toHaveLength(9);
    for (const line of lines) expect(LogEventSchema.safeParse(line).success).toBe(true);
    expect(LogEventSchema.safeParse({ ...lines[0], level: "warning" }).success).toBe(false);
    expect(LogEventSchema.safeParse({ ...lines[0], timestamp: String(Date.now()) }).success).toBe(false);
    c.close();
  });
});

describe("(d) levels", () => {
  it("passes the six, sends warning as warn, any other word as info, and defaults to info", async () => {
    const { c } = client();
    const levels = ["trace", "debug", "info", "warn", "error", "fatal"] as const;
    for (const level of levels) c.captureLog(level, { level });
    c.captureLog("warning", { level: "warning" });
    c.captureLog("verbose", { level: "verbose" as any });
    c.captureLog("number", { level: 5 as any });
    c.captureLog("default");
    c.captureLog("empty options", {});
    const lines = await sent(c);
    expect(lines.map((l) => [l.body, l.level])).toEqual([
      ...levels.map((l) => [l, l]),
      ["warning", "warn"],
      ["verbose", "info"],
      ["number", "info"],
      ["default", "info"],
      ["empty options", "info"],
    ]);
    c.close();
  });
});

describe("(e) limits, on both sides", () => {
  it("body: 32,768 characters stay, 32,769 are cut to 32,768 with a visible note", async () => {
    expect((await oneLine(undefined, "b".repeat(32_768))).body).toBe("b".repeat(32_768));
    const cut = (await oneLine(undefined, "b".repeat(32_769))).body as string;
    expect(cut).toHaveLength(32_768);
    expect(cut.endsWith("…[clipped]")).toBe(true);
    expect(cut.startsWith("bbbb")).toBe(true);
  });

  it("key: 128 characters stay, 129 are cut to 128; an empty key is dropped", async () => {
    const line = await oneLine({ [`k${"y".repeat(127)}`]: 1, [`j${"y".repeat(128)}`]: 2, "": 3, kept: 4 });
    expect(Object.keys(line.attributes)).toEqual([`k${"y".repeat(127)}`, `j${"y".repeat(127)}`, "kept"]);
    expect(Object.keys(line.attributes).every((k) => k.length <= 128)).toBe(true);
    expect(line.attributes[`j${"y".repeat(127)}`]).toBe(2);
  });

  it("keys: 64 stay, the 65th is dropped, and the first 64 are the ones kept", async () => {
    const make = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));
    expect(Object.keys((await oneLine(make(64))).attributes)).toHaveLength(64);
    const line = await oneLine(make(65));
    expect(Object.keys(line.attributes)).toEqual(Array.from({ length: 64 }, (_, i) => `k${i}`));
  });

  it("value: 1,024 characters stay, 1,025 are cut to 1,024 with a note, nested too", async () => {
    const line = await oneLine({ ok: "v".repeat(1024), over: "v".repeat(1025), deep: { list: ["v".repeat(1025)] } });
    expect(line.attributes.ok).toBe("v".repeat(1024));
    expect(line.attributes.over).toHaveLength(1024);
    expect(line.attributes.over.endsWith("…[clipped]")).toBe(true);
    expect(line.attributes.deep.list[0]).toHaveLength(1024);
    expect(line.attributes.deep.list[0].endsWith("…[clipped]")).toBe(true);
  });

  it("array: 100 items stay, 101 are cut to 100", async () => {
    const line = await oneLine({ a: Array.from({ length: 100 }, (_, i) => i), b: Array.from({ length: 101 }, (_, i) => i) });
    expect(line.attributes.a).toHaveLength(100);
    expect(line.attributes.b).toEqual(Array.from({ length: 100 }, (_, i) => i));
  });

  it("keys: names every object inherits do not slip past the cap of 64", async () => {
    const inherited = ["constructor", "toString", "valueOf", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"];
    const input = Object.fromEntries([...inherited, ...Array.from({ length: 64 }, (_, i) => `k${i}`)].map((k, i) => [k, i]));
    const line = await oneLine(input);
    expect(Object.keys(line.attributes)).toEqual(Object.keys(input).slice(0, 64));
    expect(Object.keys(line.attributes)).toHaveLength(64);
    expect(LogEventSchema.safeParse(line).success).toBe(true);
  });

  it("keys: a __proto__ key from JSON.parse is dropped and leaves the prototype of the attributes alone", async () => {
    const line = await oneLine(JSON.parse('{"__proto__":{"x":1},"ok":1}'));
    expect(Object.keys(line.attributes)).toEqual(["ok"]);
    expect(Object.getPrototypeOf(line.attributes)).toBe(Object.prototype);
    expect(line.attributes.x).toBeUndefined();
    expect(LogEventSchema.safeParse(line).success).toBe(true);
  });

  it("service and release over 64 characters and environment over 32 are cut, and the line parses", async () => {
    const line = await oneLine(undefined, "m", undefined, { service: "s".repeat(80), environment: "e".repeat(40), release: "r".repeat(80) });
    expect(line.service).toBe("s".repeat(64));
    expect(line.environment).toBe("e".repeat(32));
    expect(line.release).toBe("r".repeat(64));
    expect(LogEventSchema.safeParse(line).success).toBe(true);
  });

  it("depth: an object six levels down is replaced, as in extra", async () => {
    const line = await oneLine({ a: { b: { c: { d: { e: { f: { g: 1 } } } } } } });
    expect(JSON.stringify(line.attributes)).toContain("[Truncated]");
    expect(JSON.stringify(line.attributes)).not.toContain('"g"');
  });

  it("a bigint becomes its decimal string; undefined, functions and symbols are dropped", async () => {
    const line = await oneLine({ big: 123456789012345678901234567890n, u: undefined, f: () => 1, s: Symbol("x"), list: [1n, undefined, () => 2], n: null });
    expect(line.attributes).toEqual({ big: "123456789012345678901234567890", list: ["1", null], n: null });
  });

  it("a surrogate pair at the cut is never split, in the body, a value or a key", async () => {
    const pair = "😀";
    // the pair straddles the place where text and note meet: high surrogate at index limit - 11
    const body = `${"a".repeat(32_768 - 11)}${pair}${"b".repeat(50)}`;
    const value = `${"a".repeat(1024 - 11)}${pair}${"b".repeat(50)}`;
    const key = `${"a".repeat(127)}${pair}`;
    const line = await oneLine({ [key]: 1, value }, body);
    for (const text of [line.body, line.attributes.value, ...Object.keys(line.attributes)]) {
      expect(lone.test(text)).toBe(false);
      expect(text.length).toBeLessThanOrEqual(text === line.body ? 32_768 : text === line.attributes.value ? 1024 : 128);
    }
    expect(line.body.endsWith("…[clipped]")).toBe(true);
    expect(Object.keys(line.attributes)[0]).toBe("a".repeat(127));
    expect(line.attributes.value.endsWith("…[clipped]")).toBe(true);
  });
});

describe("(f) scrub", () => {
  it("masks token=abc123 and a Bearer token in the body and in a value", async () => {
    const text = "reset failed: token=abc123 Authorization: Bearer xyz789abc";
    const line = await oneLine({ detail: text, nested: { list: [text] } }, text);
    for (const out of [line.body, line.attributes.detail, line.attributes.nested.list[0]]) {
      expect(out).toBe("reset failed: token=[secret] Authorization: Bearer [token]");
    }
  });

  it("masks a secret before the text is cut, so a cut never leaves a piece of it", async () => {
    const secret = "Bearer 0123456789abcdefghijABCDEFGHIJ0123456789";
    const line = await oneLine({ v: `${"w ".repeat(500)}${secret}` }, `${"w ".repeat(16_380)}${secret}`);
    expect(line.body).not.toContain("0123456789");
    expect(line.attributes.v).not.toContain("0123456789");
  });

  it("drops attributes named like secrets or requests, at any depth, and keeps e-mails", async () => {
    const line = await oneLine(
      { password: "p", headers: { a: "b" }, body: "x", query: "q", params: {}, apiKey: "k", user: { email: "ann@example.com", authorization: "z" }, contact: "ann@example.com", kept: 1 },
      "mail ann@example.com",
    );
    expect(line.attributes).toEqual({ user: { email: "ann@example.com" }, contact: "ann@example.com", kept: 1 });
    expect(line.body).toBe("mail ann@example.com");
  });

  it("leaves the caller's object as it was, and survives a cycle", async () => {
    const attributes: Record<string, unknown> = { token: "t", text: "token=abc123", list: [1, { password: "p" }] };
    attributes.self = attributes;
    const before = JSON.stringify({ ...attributes, self: undefined });
    const line = await oneLine(attributes);
    expect(JSON.stringify({ ...attributes, self: undefined })).toBe(before);
    expect(attributes.self).toBe(attributes);
    expect(line.attributes.text).toBe("token=[secret]");
    expect(line.attributes.self).toBe("[Circular]");
    expect(line.attributes).not.toHaveProperty("token");
  });
});

describe("(g) the queue while the network is down", () => {
  /** Network back: what was sent, and what was reported as dropped. */
  async function backUp(c: OverseerClient, onDropped: ReturnType<typeof vi.fn>) {
    respond = ok;
    const before = calls.length;
    await c.flush();
    const wire = wireOf(calls.slice(before));
    const drops = onDropped.mock.calls.map(([d]) => d);
    expect(drops.every((d) => d.reason === "queue_full" && d.status === 0)).toBe(true);
    return { wire, droppedIds: drops.flatMap((d) => d.eventIds ?? []) as string[], dropped: drops.reduce((n: number, d) => n + d.events, 0) as number };
  }

  it("one error then 250 logs keep the error and the newest 200 logs, and the 50 oldest are reported as queue_full", async () => {
    respond = down;
    const { c, onDropped } = client();
    const errorId = c.captureException(new Error("first"));
    const ids = Array.from({ length: 250 }, (_, i) => c.captureLog(`line ${i}`));
    await vi.advanceTimersByTimeAsync(1100);
    const r = await backUp(c, onDropped);
    expect(MAX_QUEUED_LOGS).toBe(200);
    expect(r.wire.filter((e) => e.type === "error").map((e) => e.event.id)).toEqual([errorId]);
    expect(r.wire.filter((e) => e.type === "log").map((e) => e.event_id)).toEqual(ids.slice(50));
    expect(new Set(r.droppedIds)).toEqual(new Set(ids.slice(0, 50)));
    expect(r.dropped).toBe(50);
    c.close();
  });

  it("1,000 errors still fit beside 200 logs; one more log drops the oldest log, one more error the oldest error", async () => {
    respond = down;
    const { c, onDropped } = client();
    const errors: string[] = [];
    const logs: string[] = [];
    for (let i = 0; i < MAX_QUEUE_SIZE; i++) errors.push(c.captureException(new Error(`e${i}`)));
    for (let i = 0; i < MAX_QUEUED_LOGS; i++) logs.push(c.captureLog(`l${i}`));
    await vi.advanceTimersByTimeAsync(1100);
    expect(onDropped).not.toHaveBeenCalled();

    logs.push(c.captureLog("one more log"));
    expect(onDropped).toHaveBeenCalledTimes(1);
    expect(onDropped.mock.calls[0][0]).toMatchObject({ events: 1, reason: "queue_full", eventIds: [logs[0]] });
    errors.push(c.captureException(new Error("one more error")));
    expect(onDropped).toHaveBeenCalledTimes(2);
    expect(onDropped.mock.calls[1][0]).toMatchObject({ events: 1, reason: "queue_full", eventIds: [errors[0]] });

    const r = await backUp(c, onDropped);
    expect(r.wire.filter((e) => e.type === "error").map((e) => e.event.id)).toEqual(errors.slice(1));
    expect(r.wire.filter((e) => e.type === "log").map((e) => e.event_id)).toEqual(logs.slice(1));
    c.close();
  });

  it("over the byte cap the oldest logs go first, then the transactions, then the errors", async () => {
    respond = down;
    const { c, onDropped } = client();
    const tx = (id: string) => ({
      type: "transaction" as const,
      event_id: id,
      trace_id: "a".repeat(32),
      span_id: "b".repeat(16),
      op: "http.server",
      name: "T".repeat(60_000),
      status: "ok" as const,
      start_timestamp: new Date().toISOString(),
      end_timestamp: new Date().toISOString(),
      spans: [],
    });
    const bigError = (label: string): string => {
      for (let k = 0; k < 100; k++) c.addBreadcrumb({ category: "fetch", message: `GET /api/item/${label}/${k} failed `.padEnd(1000, "x") });
      return c.captureException(new Error(`offline ${label}`));
    };
    const words = "lorem ipsum ".repeat(2700); // about 32,000 characters
    const errors = Array.from({ length: 5 }, (_, i) => bigError(`a${i}`));
    for (let i = 0; i < 5; i++) c.captureTransaction(tx(`tx${i}`));
    const logs = Array.from({ length: 60 }, () => c.captureLog(words, { attributes: Object.fromEntries(Array.from({ length: 20 }, (_, k) => [`k${k}`, "lorem ipsum ".repeat(80)])) }));
    await vi.advanceTimersByTimeAsync(1100);
    expect(onDropped).not.toHaveBeenCalled();

    const droppedIds = (): string[] => onDropped.mock.calls.flatMap(([d]) => d.eventIds ?? []);
    const added: string[] = [];
    while (!droppedIds().some((id) => id.startsWith("tx")) && added.length < 400) added.push(bigError(`late${added.length}`));
    const firstTx = droppedIds().findIndex((id) => id.startsWith("tx"));
    expect(firstTx).toBeGreaterThan(0);
    // up to the first transaction only logs went, the oldest first, and all of them
    expect(droppedIds().slice(0, firstTx)).toEqual(logs);
    while (!droppedIds().some((id) => errors.includes(id)) && added.length < 400) added.push(bigError(`later${added.length}`));
    const ids = droppedIds();
    const firstError = ids.findIndex((id) => errors.includes(id));
    expect(firstError).toBeGreaterThan(firstTx);
    expect(ids.slice(firstTx, firstError)).toEqual(["tx0", "tx1", "tx2", "tx3", "tx4"]);
    expect(MAX_QUEUE_BYTES).toBe(5 * 1024 * 1024);
    c.close();
  });
});

describe("(h) one request", () => {
  it("an error, a message, a transaction and logs leave in one request, in queue order", async () => {
    const { c } = client();
    const e = c.captureException(new Error("boom"));
    const l1 = c.captureLog("one");
    const m = c.captureMessage("hello");
    c.captureTransaction({
      type: "transaction",
      event_id: "tx-1",
      trace_id: "a".repeat(32),
      span_id: "b".repeat(16),
      op: "task",
      name: "job",
      status: "ok",
      start_timestamp: new Date().toISOString(),
      end_timestamp: new Date().toISOString(),
      spans: [],
    });
    const l2 = c.captureLog("two");
    await vi.advanceTimersByTimeAsync(1100);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.events.map((w: any) => w.event_id ?? w.event?.id ?? w.id)).toEqual([e, l1, m, "tx-1", l2]);
    expect(calls[0].body.events.map((w: any) => w.type)).toEqual(["error", "log", "message", "transaction", "log"]);
    c.close();
  });
});

describe("(i) a line the server refuses", () => {
  it("is reported to onDropped with its event_id", async () => {
    respond = () => new Response(JSON.stringify({ received: 1, dropped: 1, droppedEvents: [{ index: 1, reason: "payment_required", type: "log" }] }), { status: 200 });
    const { c, onDropped } = client();
    c.captureException(new Error("boom"));
    const id = c.captureLog("refused");
    await c.flush();
    expect(onDropped).toHaveBeenCalledTimes(1);
    expect(onDropped.mock.calls[0][0]).toEqual({ events: 1, status: 200, reason: "payment_required", eventIds: [id] });
    c.close();
  });
});

describe("(j) a retry", () => {
  it("sends the same batch, with the same ids and order, after a 503", async () => {
    let n = 0;
    respond = () => (++n === 1 ? down() : ok());
    const { c } = client();
    c.captureException(new Error("boom"));
    c.captureLog("one");
    c.captureLog("two", { level: "error", attributes: { a: 1 } });
    await vi.advanceTimersByTimeAsync(1100);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);
    expect(logsOf([calls[1]]).map((l) => l.event_id)).toEqual(logsOf([calls[0]]).map((l) => l.event_id));
    expect(calls[1].body.events).toEqual(calls[0].body.events);
    expect(logsOf([calls[1]])).toHaveLength(2);
    c.close();
  });
});

describe("(k) page hide", () => {
  const hide = async () => {
    win.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(0);
  };

  it("the keepalive request holds the error and no log; the logs go in the next normal flush", async () => {
    const { c } = client();
    const e = c.captureException(new Error("boom"));
    const l1 = c.captureLog("one");
    const l2 = c.captureLog("two");
    await hide();
    expect(calls).toHaveLength(1);
    expect(calls[0].keepalive).toBe(true);
    expect(calls[0].body.events.map((w: any) => w.type)).toEqual(["error"]);
    expect(calls[0].body.events[0].event.id).toBe(e);
    await vi.advanceTimersByTimeAsync(1100);
    expect(calls).toHaveLength(2);
    expect(calls[1].keepalive).toBe(false);
    expect(logsOf([calls[1]]).map((l) => l.event_id)).toEqual([l1, l2]);
    c.close();
  });

  it("with only logs queued nothing is sent at hide, and they are sent after", async () => {
    const { c } = client();
    const l1 = c.captureLog("one");
    await hide();
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1100);
    expect(logsOf().map((l) => l.event_id)).toEqual([l1]);
    c.close();
  });

  it("an event the app captures from onDropped during the hide flush is kept, and the logs stay queued", async () => {
    const { claimKeepalive, KEEPALIVE_MAX_BYTES } = await import("../keepalive");
    let hookId = "";
    const onDropped = vi.fn((d: any) => {
      if (d.reason === "too_large") hookId = c.captureMessage("from the hook");
    });
    const { c } = client({ onDropped });
    // Clipping cuts only long strings and arrays, so 1,000 values of 100 characters stay over the keepalive limit with no breadcrumbs.
    c.captureException(new Error("huge"), { extra: Object.fromEntries(Array.from({ length: 1_000 }, (_, i) => [`k${i}`, "v".repeat(100)])) });
    const l1 = c.captureLog("one");
    const l2 = c.captureLog("two");
    // The budget is used up, so the loop breaks right after the drop, with the hook's message still queued.
    const held = claimKeepalive(KEEPALIVE_MAX_BYTES - 100)!;
    expect(held).not.toBeNull();
    try {
      await hide();
    } finally {
      held();
    }
    expect(onDropped).toHaveBeenCalledWith(expect.objectContaining({ reason: "too_large" }));
    expect(hookId).not.toBe("");
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1500);
    const all = wireOf();
    expect(all.filter((e) => e.type === "message").map((e) => e.id)).toEqual([hookId]);
    expect(logsOf().map((l) => l.event_id)).toEqual([l1, l2]);
    c.close();
  });

  it("a pending batch that already holds logs goes whole", async () => {
    respond = down;
    const { c } = client();
    c.captureException(new Error("boom"));
    const l1 = c.captureLog("one");
    await vi.advanceTimersByTimeAsync(1100);
    expect(calls).toHaveLength(1);
    respond = ok;
    await hide();
    const keepalive = calls.filter((x) => x.keepalive);
    expect(keepalive).toHaveLength(1);
    expect(logsOf(keepalive).map((l) => l.event_id)).toEqual([l1]);
    c.close();
  });
});

describe("(n) an onDropped hook that logs", () => {
  it("cannot feed on its own drops: 250 logs, network down, the hook calls captureLog", { timeout: 5000 }, async () => {
    respond = down;
    let inHook = 0;
    const onDropped = vi.fn(() => {
      inHook++;
      expect(c.captureLog("the sdk dropped a line")).toBe("");
    });
    const { c } = client({ onDropped });
    const ids = Array.from({ length: 250 }, (_, i) => c.captureLog(`line ${i}`));
    await vi.advanceTimersByTimeAsync(1100);
    const dropped = () => onDropped.mock.calls.flatMap(([d]: any[]) => d.eventIds ?? []) as string[];
    expect(new Set(dropped())).toEqual(new Set(ids.slice(0, 50)));
    expect(dropped()).toHaveLength(50);
    const hookCalls = onDropped.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1100);
    expect(onDropped.mock.calls.length).toBe(hookCalls);
    respond = ok;
    const lines = await sent(c);
    expect(lines.map((l) => l.event_id)).toEqual(ids.slice(50));
    expect(inHook).toBe(hookCalls);
    c.close();
  });

  it.each([
    ["only counts", () => {}],
    ["throws", () => { throw new Error("app bug"); }],
  ] as Array<[string, () => void]>)("a log call works again after the report, when the hook %s", { timeout: 5000 }, async (_name, hook) => {
    respond = down;
    const onDropped = vi.fn(hook);
    const { c } = client({ onDropped });
    const ids = Array.from({ length: 250 }, (_, i) => c.captureLog(`line ${i}`));
    await vi.advanceTimersByTimeAsync(1100);
    expect(onDropped).toHaveBeenCalled();
    const id = c.captureLog("after the report");
    expect(id).not.toBe("");
    respond = ok;
    const lines = (await sent(c)).map((l) => l.event_id);
    expect(lines).toContain(id);
    expect(lines).toContain(ids[249]);
    c.close();
  });
});

describe("(l) every entry", () => {
  const entries: Array<[string, () => Promise<Record<string, unknown>>]> = [
    ["@codmir/sdk", () => import("../../index") as any],
    ["browser", () => import("../../browser/index") as any],
    ["express", () => import("../../express/index") as any],
    ["nextjs", () => import("../../nextjs/index") as any],
    ["react-native", () => import("../../react-native/index") as any],
    ["remix", () => import("../../remix/index") as any],
    ["verify", () => import("../../verify/index") as any],
  ];

  it.each(entries)("%s exports captureLog next to captureMessage", async (_name, load) => {
    const mod = await load();
    expect(typeof mod.captureMessage).toBe("function");
    expect(typeof mod.captureLog).toBe("function");
  });

  it("a second copy of the module reaches the first copy's client", async () => {
    const slots = globalThis as Record<symbol, unknown>;
    const slot = Symbol.for("codmir.overseer.client");
    delete slots[slot];
    vi.resetModules();
    const a = await import("../index");
    vi.resetModules();
    const b = await import("../index");
    expect(a).not.toBe(b);
    a.init({ dsn: DSN, clientKey: "osk_test", sendLogs: true });
    const id = b.captureLog("from copy b", { attributes: { copy: "b" } });
    expect(id).not.toBe("");
    await a.flush();
    expect(logsOf().map((l) => [l.event_id, l.body])).toEqual([[id, "from copy b"]]);
    a.close();
    delete slots[slot];
  });

  it("before init the function does nothing", () => {
    const slots = globalThis as Record<symbol, unknown>;
    delete slots[Symbol.for("codmir.overseer.client")];
    return import("../index").then((mod) => {
      mod.close();
      expect(mod.captureLog("early")).toBe("");
    });
  });
});

describe("(m) never throws", () => {
  it("a missing or non-string message is turned into text, and a throwing getter only costs the attributes", async () => {
    const { c } = client();
    const boom = {
      get bad(): never {
        throw new Error("getter");
      },
    };
    expect(() => c.captureLog(undefined as any)).not.toThrow();
    expect(() => c.captureLog(42 as any)).not.toThrow();
    expect(c.captureLog("with getter", { attributes: boom })).not.toBe("");
    expect(c.captureLog("null options", null as any)).not.toBe("");
    expect(c.captureLog("array attributes", { attributes: [1, 2] as any })).not.toBe("");
    const lines = await sent(c);
    expect(lines.map((l) => l.body)).toEqual(["undefined", "42", "with getter", "null options", "array attributes"]);
    expect(lines[2]).not.toHaveProperty("attributes");
    for (const line of lines) expect(LogEventSchema.safeParse(line).success).toBe(true);
    c.close();
  });

  it("a message that cannot be turned into text returns an empty id", () => {
    const { c } = client();
    const hostile = {
      toString(): string {
        throw new Error("no text");
      },
    };
    expect(c.captureLog(hostile as any)).toBe("");
    c.close();
  });
});

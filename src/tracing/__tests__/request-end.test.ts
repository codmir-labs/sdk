/**
 * A request's scope and transaction end when its response has been sent: work the handler left running no longer carries
 * the request's user or URL, and a streamed body is timed to its last chunk.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Codmir from "../../express/index";
import { withCodmirTracing } from "../../nextjs/server";
import { captureException, close, flush, init, setUser, type OverseerEvent } from "../../overseer/index";
import { STREAM_END_BACKSTOP_MS } from "../server";
import { sentTransactions, type FetchCall } from "./helpers";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let calls: FetchCall[];
let events: OverseerEvent[];

beforeEach(() => {
  calls = [];
  events = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response("{}", { status: 200 });
    }),
  );
  init({
    dsn: "https://ingest.example.test/api/overseer",
    clientKey: "osk_test",
    tracesSampleRate: 1,
    includeSourceContext: false,
    beforeSend: (event) => (events.push(event), null),
  });
});
afterEach(() => {
  close();
  vi.unstubAllGlobals();
});

const durationOf = (tx: { start_timestamp: string; end_timestamp: string }): number => Date.parse(tx.end_timestamp) - Date.parse(tx.start_timestamp);
const transactions = async () => (await flush(), sentTransactions(calls));

/** A body of `chunks` pieces, one every `gapMs`; `failAfter` errors it after that many. */
function slowBody(chunks: number, gapMs: number, failAfter?: number): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      await sleep(gapMs);
      if (failAfter !== undefined && sent === failAfter) return controller.error(new Error("stream broke"));
      if (sent === chunks) return controller.close();
      controller.enqueue(encoder.encode(`chunk-${sent++};`));
    },
  });
}

describe("background work started inside a request", () => {
  it("through traceServerRequest: an event captured after the response carries no request user or URL", async () => {
    const handler = withCodmirTracing(
      async () => {
        setUser({ id: "alice", email: "alice@example.com" });
        setTimeout(() => captureException(new Error("late")), 30);
        captureException(new Error("early"));
        return Response.json({ ok: true });
      },
      { route: "/api/orders" },
    );
    await (await handler(new Request("https://app.example.test/api/orders"))).text();
    await sleep(60);
    const early = events.find((e) => e.message === "early")!;
    const late = events.find((e) => e.message === "late")!;
    expect(early.user).toMatchObject({ id: "alice" });
    expect(early.request?.url).toBe("https://app.example.test/api/orders");
    expect(late.user).toBeUndefined();
    expect(late.request).toBeUndefined();
  });

  it("through the Express middleware: an event captured after the response carries no request user or URL", async () => {
    const listeners: Record<string, Array<() => void>> = {};
    const req: any = { method: "GET", url: "/orders/1", originalUrl: "/orders/1", path: "/orders/1", baseUrl: "", params: {}, query: {}, headers: {} };
    const res: any = { statusCode: 200, on: (name: string, fn: () => void) => ((listeners[name] ??= []).push(fn), res) };
    await new Promise<void>((resolve) => {
      Codmir.requestHandler()(req, res, () => {
        Codmir.tracingHandler()(req, res, () => {
          setUser({ id: "alice", email: "alice@example.com" });
          setTimeout(() => captureException(new Error("late")), 30);
          captureException(new Error("early"));
          resolve();
        });
      });
    });
    for (const fn of listeners.finish ?? []) fn();
    await sleep(60);
    const early = events.find((e) => e.message === "early")!;
    const late = events.find((e) => e.message === "late")!;
    expect(early.user).toMatchObject({ id: "alice" });
    expect(early.request?.url).toBe("/orders/1");
    expect(late.user).toBeUndefined();
    expect(late.request).toBeUndefined();
  });
});

describe("a streamed response", () => {
  const streaming = (body: () => BodyInit, init?: ResponseInit) =>
    withCodmirTracing(async () => new Response(body(), init), { route: "/api/stream" });

  it("is timed to the end of its body", async () => {
    const handler = streaming(() => slowBody(4, 20), { status: 200, headers: { "x-kind": "stream" } });
    const res = await handler(new Request("https://app.example.test/api/stream"));
    await res.text();
    const [tx] = await transactions();
    expect(durationOf(tx)).toBeGreaterThanOrEqual(60);
    expect(tx.status).toBe("ok");
  });

  it("marks the transaction as an error when the stream fails midway", async () => {
    const handler = streaming(() => slowBody(5, 10, 2));
    const res = await handler(new Request("https://app.example.test/api/stream"));
    await expect(res.text()).rejects.toThrow("stream broke");
    const [tx] = await transactions();
    expect(tx.status).toBe("error");
  });

  it("ends when the client cancels the body", async () => {
    const res = await streaming(() => slowBody(50, 10))(new Request("https://app.example.test/api/stream"));
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    const txs = await transactions();
    expect(txs).toHaveLength(1);
  });

  it("hands on the same bytes, status, status text and headers", async () => {
    const original = new Response(slowBody(5, 2), { status: 206, statusText: "Partial", headers: { "x-kind": "stream", "content-type": "text/plain" } });
    const res = await withCodmirTracing(async () => original, { route: "/api/stream" })(new Request("https://app.example.test/api/stream"));
    expect(res.status).toBe(206);
    expect(res.statusText).toBe("Partial");
    expect(res.headers.get("x-kind")).toBe("stream");
    expect(res.headers.get("content-type")).toBe("text/plain");
    expect(await res.text()).toBe("chunk-0;chunk-1;chunk-2;chunk-3;chunk-4;");
  });

  it("ends a response with no body at once", async () => {
    const res = await withCodmirTracing(async () => new Response(null, { status: 204 }), { route: "/api/none" })(new Request("https://app.example.test/api/none"));
    expect(res.status).toBe(204);
    expect(await transactions()).toHaveLength(1);
  });

  it("keeps the request's user and URL for a capture inside the handler", async () => {
    const handler = withCodmirTracing(
      async () => {
        setUser({ id: "alice" });
        await sleep(5);
        captureException(new Error("inside"));
        return new Response(slowBody(2, 5));
      },
      { route: "/api/stream" },
    );
    await (await handler(new Request("https://app.example.test/api/stream"))).text();
    expect(events[0].user).toMatchObject({ id: "alice" });
    expect(events[0].request?.url).toBe("https://app.example.test/api/stream");
  });
});

describe("a response whose body nobody finishes", () => {
  const url = "https://app.example.test/api/stream";
  /** A handler that sets a user, then captures from work that resumes only when `release` is called. */
  function withLateCapture(method: string) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const response = new Response(slowBody(3, 1));
    const handler = withCodmirTracing(
      async () => {
        setUser({ id: "alice" });
        void gate.then(() => captureException(new Error("late")));
        return response;
      },
      { route: "/api/stream" },
    );
    return { response, release, run: () => handler(new Request(url, { method })) };
  }

  it("a HEAD request ends at once and returns the handler's own Response", async () => {
    const { response, release, run } = withLateCapture("HEAD");
    const res = await run();
    expect(res).toBe(response);
    expect(await transactions()).toHaveLength(1);
    release();
    await sleep(10);
    expect(events.find((e) => e.message === "late")!.user).toBeUndefined();
  });

  it("a HEAD request in any case ends at once", async () => {
    const handler = withCodmirTracing(async () => new Response(slowBody(3, 1)), { route: "/api/stream" });
    await handler(new Request(url, { method: "head" }));
    expect(await transactions()).toHaveLength(1);
  });

  describe("with fake timers", () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
    afterEach(() => vi.useRealTimers());

    it("ends the transaction and the scope after the bound and marks it timed out", async () => {
      const { release, run } = withLateCapture("GET");
      await run();
      await vi.advanceTimersByTimeAsync(STREAM_END_BACKSTOP_MS - 1000);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(events.find((e) => e.message === "late")!.user).toMatchObject({ id: "alice" });
      await vi.advanceTimersByTimeAsync(1000);
      vi.useRealTimers();
      const txs = await transactions();
      expect(txs).toHaveLength(1);
      expect(txs[0].tags).toMatchObject({ "codmir.stream_timed_out": "true" });
    });

    it("a capture after the bound carries no request user", async () => {
      const { release, run } = withLateCapture("GET");
      await run();
      await vi.advanceTimersByTimeAsync(STREAM_END_BACKSTOP_MS);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(events.find((e) => e.message === "late")!.user).toBeUndefined();
    });

    it("a read before the bound ends it normally, and stays unmarked after the bound", async () => {
      const res = await withCodmirTracing(async () => new Response("done"), { route: "/api/stream" })(new Request(url));
      await res.text();
      await vi.advanceTimersByTimeAsync(STREAM_END_BACKSTOP_MS);
      vi.useRealTimers();
      const txs = await transactions();
      expect(txs).toHaveLength(1);
      expect(txs[0].tags?.["codmir.stream_timed_out"]).toBeUndefined();
    });
  });

  it("unrefs the backstop timer when the runtime has unref, and clears it when the body ends", async () => {
    const unref = vi.fn();
    const clear = vi.fn();
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    let backstop: unknown;
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
      const t = realSet(fn, ms, ...rest) as unknown as { unref?: () => void };
      if (ms === STREAM_END_BACKSTOP_MS) {
        backstop = t;
        t.unref = unref;
      }
      return t;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((t: Parameters<typeof clearTimeout>[0]) => {
      if (t === backstop) clear();
      realClear(t);
    }) as typeof clearTimeout;
    try {
      const res = await withCodmirTracing(async () => new Response("x"), { route: "/api/stream" })(new Request(url));
      expect(unref).toHaveBeenCalledTimes(1);
      await res.text();
      expect(clear).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    }
  });
});

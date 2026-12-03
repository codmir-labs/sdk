/**
 * The server places that send a path mask a secret-shaped segment first: the request scope's `request.url`, the route a
 * transaction is named by (`pathOf`, used by the Hono, Next.js and Remix integrations), the Express breadcrumb and
 * transaction name, and the Remix loader and action breadcrumbs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as express from "../../express/index";
import * as remix from "../../remix/index";
import { requestScopeFrom } from "../request-scope";
import { pathOf } from "../../tracing/server";

const HEX = "abcdef0123456789abcdef0123456789";
const RESET = `/reset/${HEX}`;
const MASKED = "/reset/[hex]";

type Sent = { request?: { url: string }; breadcrumbs?: Array<{ message: string; data?: Record<string, unknown> }> };
let sent: Sent[];
let txs: Array<{ name: string }>;

beforeEach(() => {
  sent = [];
  txs = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      for (const wire of JSON.parse(String(init?.body ?? "{}")).events ?? []) {
        if (wire.type === "error") sent.push(wire.event);
        if (wire.type === "transaction") txs.push(wire);
      }
      return new Response("{}", { status: 200 });
    }),
  );
});
afterEach(() => {
  express.close();
  vi.unstubAllGlobals();
});

describe("masked server sites", () => {
  it("requestScopeFrom: an absolute URL and a bare path", () => {
    expect(requestScopeFrom({ url: `https://h.example${RESET}?t=1`, method: "GET" }).url).toBe(`https://h.example${MASKED}`);
    expect(requestScopeFrom({ url: `${RESET}?t=1`, method: "GET", host: "h.example", protocol: "https" }).url).toBe(`https://h.example${MASKED}`);
    expect(requestScopeFrom({ url: `${RESET}?t=1`, method: "GET" }).url).toBe(MASKED);
  });

  it("pathOf, the route of a server transaction name", () => {
    expect(pathOf(`https://h.example${RESET}?t=1`)).toBe(MASKED);
    expect(pathOf("https://h.example/users/42")).toBe("/users/42");
  });

  it("express: the breadcrumb's message, url and path, and the event's request url", async () => {
    express.init({ dsn: "https://ingest.example.test/api/overseer", clientKey: "osk_test" });
    const req: any = { method: "GET", url: `${RESET}?t=1`, originalUrl: `${RESET}?t=1`, path: RESET, baseUrl: "", params: {}, query: {}, headers: { host: "h.example" }, protocol: "https" };
    const res: any = { statusCode: 200, on() { return this; } };
    express.requestHandler()(req, res, () => express.captureException(new Error("x")));
    await express.flush();
    expect(JSON.stringify(sent)).not.toContain(HEX);
    const crumb = sent[0]!.breadcrumbs!.find((c) => c.message.startsWith("GET "))!;
    expect(crumb.message).toBe(`GET ${MASKED}`);
    expect(crumb.data).toMatchObject({ url: MASKED, path: MASKED });
    expect(sent[0]!.request!.url).toBe(`https://h.example${MASKED}`);
  });

  it("express: the transaction name of a request with no matched route", async () => {
    express.init({ dsn: "https://ingest.example.test/api/overseer", clientKey: "osk_test", tracesSampleRate: 1 });
    const req: any = { method: "GET", url: RESET, originalUrl: RESET, path: RESET, baseUrl: "", params: {}, query: {}, headers: {} };
    const handlers: Array<() => void> = [];
    const res: any = { statusCode: 200, on(_e: string, fn: () => void) { handlers.push(fn); return this; } };
    express.tracingHandler()(req, res, () => undefined);
    handlers.forEach((f) => f());
    await express.flush();
    const tx = txs.at(-1)!;
    expect(tx.name).toBe(`GET ${MASKED}`);
    expect(JSON.stringify(tx)).not.toContain(HEX);
  });

  it("remix: the loader and action breadcrumbs", async () => {
    remix.init({ dsn: "https://ingest.example.test/api/overseer", clientKey: "osk_test" });
    const args = (method: string) => ({ request: new Request(`https://h.example${RESET}?t=1`, { method }), params: {}, context: {} }) as never;
    const boom = async () => {
      throw new Error("boom");
    };
    await Promise.allSettled([remix.wrapLoader(boom as never)(args("GET")), remix.wrapAction(boom as never)(args("POST"))]);
    await remix.flush();
    expect(sent.length).toBeGreaterThan(0);
    expect(JSON.stringify(sent)).not.toContain(HEX);
    const messages = sent.flatMap((e) => (e.breadcrumbs ?? []).map((c) => c.message));
    expect(messages).toContain(`Loader: GET ${MASKED}`);
    expect(messages).toContain(`Action: POST ${MASKED}`);
  });
});

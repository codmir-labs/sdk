// @vitest-environment jsdom
/**
 * Every place that sends a path masks a secret-shaped segment first: the request breadcrumb and its span data, the
 * navigation breadcrumb, the event's request url, the page transaction and the feedback body. A place that only compares a path
 * (the SDK's own endpoints, the key that starts a new trace) still sees the raw one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { close, getClient, init, captureException, type OverseerEvent } from "../index";
import { getActiveSpan, instrumentFetch } from "../../tracing/index";
import { startBrowserTracing } from "../../tracing/browser";
import { isSdkRequest, requestPath, spanUrl } from "../../tracing/url-match";
import { trackNavigation } from "../navigation";
import { browserRequest } from "../runtime-context";
import { setup, teardown, PAGE, type Harness } from "../../feedback/__tests__/harness";

const HEX = "abcdef0123456789abcdef0123456789";
const RESET = `/reset/${HEX}`;
const MASKED = "/reset/[hex]";

let events: OverseerEvent[];
let stops: Array<() => void>;
beforeEach(() => {
  events = [];
  stops = [];
  window.history.replaceState(null, "", "/start");
  init({ clientKey: "k", dsn: "https://ingest.example.test/api/overseer", includeSourceContext: false, beforeSend: (e) => (events.push(e), null) });
});
afterEach(() => {
  for (const stop of stops.reverse()) stop();
  close();
  vi.unstubAllGlobals();
});

const crumbs = () => (getClient() as unknown as { breadcrumbs: Array<{ category: string; message: string; data: Record<string, unknown> }> }).breadcrumbs;

describe("masked sites", () => {
  it("url-match spanUrl and requestPath", () => {
    const url = new URL(`https://api.example.com${RESET}?x=1`);
    expect(spanUrl(url, "scrubbed")).toBe(`https://api.example.com${MASKED}`);
    expect(requestPath(url, "scrubbed")).toBe(MASKED);
  });

  it("fetch: the breadcrumb message, and the span's name and url data", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    stops.push(instrumentFetch({ breadcrumbs: true }));
    init({ clientKey: "k", dsn: "https://ingest.example.test/api/overseer", includeSourceContext: false, tracesSampleRate: 1 });
    stops.push(startBrowserTracing());
    const root = getActiveSpan() as unknown as { recorder: { spans: Array<{ description?: string; data?: Record<string, unknown> }> } };
    await fetch(`https://api.example.com${RESET}?t=1`);
    const c = crumbs().filter((x) => x.category === "fetch").at(-1)!;
    expect(JSON.stringify(c)).not.toContain(HEX);
    expect(c.message).toContain(MASKED);
    const span = root.recorder.spans.at(-1)!;
    expect(span.description).toBe(`GET ${MASKED}`);
    expect(span.data?.url).toBe(`https://api.example.com${MASKED}`);
  });

  it("navigation breadcrumb: the page that loaded and each pushState", () => {
    window.history.replaceState(null, "", `${RESET}#/invite/X7K2P9`);
    stops.push(trackNavigation());
    const c = crumbs().filter((x) => x.category === "navigation").at(-1)!;
    expect(c.message).toBe(`${MASKED}#/invite/[token]`);
    expect(JSON.stringify(c)).not.toContain(HEX);
    expect(JSON.stringify(c)).not.toContain("X7K2P9");
  });

  it("the event's request url in a browser (runtime-context browserRequest)", () => {
    window.history.replaceState(null, "", `${RESET}#!/invite/X7K2P9`);
    expect(browserRequest()?.url).toMatch(/\/reset\/\[hex\]#!\/invite\/\[token\]$/);
    captureException(new Error("x"));
    expect(JSON.stringify(events.at(-1))).not.toContain(HEX);
  });

  it("browser tracing: the pageload name and data.url are masked; routeName still gets the raw path", async () => {
    window.history.replaceState(null, "", RESET);
    const seen: string[] = [];
    stops.push(startBrowserTracing({ routeName: (p) => (seen.push(p), undefined) }));
    const tx = getActiveSpan() as unknown as { name: string; data?: Record<string, unknown> };
    expect(tx.name).toBe(MASKED);
    expect(JSON.stringify(tx)).not.toContain(HEX);
    expect(seen).toEqual([RESET]);
  });

  describe("feedback", () => {
    let h: Harness;
    afterEach(() => teardown(h));
    it("pagePath and the failed request's path", async () => {
      h = await setup({}, { page: `${PAGE}${RESET}?t=1` });
      h.overseer.addBreadcrumb({ category: "fetch", message: "x", data: { method: "GET", url: `${PAGE}/api/invite/X7K2P9`, status: 500 } });
      await h.fb.sendFeedback("broken");
      const body = h.door.accepted[0] as { pagePath: string; failed: { path: string } };
      expect(body.pagePath).toBe(MASKED);
      expect(body.failed.path).toBe("/api/invite/[token]");
      expect(JSON.stringify(body)).not.toContain(HEX);
    });
    it("a path the app passes itself", async () => {
      h = await setup({});
      await h.fb.sendFeedback({ text: "x", pagePath: RESET, failedRequest: { method: "GET", path: `/invite/X7K2P9`, status: 500 } } as never);
      const body = h.door.accepted[0] as { pagePath: string; failed: { path: string } };
      expect(body.pagePath).toBe(MASKED);
      expect(body.failed.path).toBe("/invite/[token]");
    });
  });
});

describe("raw sites", () => {
  it("the SDK's own endpoints are matched on the raw path", () => {
    const dsn = "https://ingest.example.test/api/overseer";
    expect(isSdkRequest(new URL("https://ingest.example.test/api/overseer/ingest"), dsn)).toBe(true);
    // a base whose path is shaped like a secret still matches itself: the comparison never sees a mask
    const odd = `https://ingest.example.test/api/${HEX}`;
    expect(isSdkRequest(new URL(`${odd}/ingest`), odd)).toBe(true);
    expect(isSdkRequest(new URL(`https://ingest.example.test/api/[hex]/ingest`), odd)).toBe(false);
  });

  it("the key that starts a new trace is raw: moving between two reset links is a navigation", async () => {
    stops.push(startBrowserTracing());
    window.history.pushState(null, "", `/reset/${"a".repeat(32)}`);
    const first = getActiveSpan();
    window.history.pushState(null, "", `/reset/${"b".repeat(32)}`);
    expect(getActiveSpan()).not.toBe(first);
    expect(getActiveSpan()?.op).toBe("navigation");
  });
});

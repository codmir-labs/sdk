// @vitest-environment jsdom
/**
 * An invalid DSN is treated as no DSN at all by every reader: the debug log, replay, `verify()` and request
 * instrumentation print nothing of it, build no URL from it and send nothing to one. A valid DSN behaves as before, and
 * the debug log prints its origin only. `fetch` is stubbed and the clock is fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Root from "../index";
import { flushReplay, startReplay, stopReplay } from "../../replay/index";
import { instrumentFetch } from "../../tracing/index";
import { verify } from "../../verify/index";

const SENSITIVE = "https://alice:hunter2@ingest.example.test:8443/api/overseer?key=secret-value#frag";
const BAD = "ingest.example.test/api/overseer?key=secret-value";
const BAD_WITH_USER = "alice:hunter2@ingest.example.test/api/overseer?key=secret-value";
const GOOD = "https://ingest.example.test/api/overseer";
const APP = "https://app.example.test/api/cart";

let fetchCalls: string[];
let teardown: Array<() => void>;

beforeEach(() => {
  fetchCalls = [];
  teardown = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request) => {
      fetchCalls.push(String(url instanceof Request ? url.url : url));
      return new Response(JSON.stringify({ stored: true, received: true }), { status: 200 });
    }),
  );
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

afterEach(() => {
  for (const fn of teardown.reverse()) fn();
  stopReplay();
  Root.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Every argument of every console call, as one string. */
function consoleText(spies: Array<ReturnType<typeof vi.spyOn>>): string {
  return spies.flatMap((s) => s.mock.calls.map((args) => JSON.stringify(args))).join("\n");
}

function spyConsole() {
  return (["log", "warn", "info", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
}

describe("the debug log", () => {
  it("prints the origin of a DSN with a user name, a password and a query, and nothing else of it", () => {
    const spies = spyConsole();
    Root.init({ dsn: SENSITIVE, clientKey: "osk_test", debug: true, environment: "production" });
    const text = consoleText(spies);
    expect(text).toContain("https://ingest.example.test:8443");
    for (const secret of ["alice", "hunter2", "secret-value", "key=", "@", "frag", "/api/overseer"]) expect(text).not.toContain(secret);
  });

  it.each([BAD, BAD_WITH_USER, "ftp://alice:hunter2@ingest.example.test/x?key=secret-value"])("says `invalid` for %#, holding nothing of the DSN", (dsn) => {
    const spies = spyConsole();
    Root.init({ dsn, clientKey: "osk_test", debug: true, environment: "production" });
    const initialized = spies[0].mock.calls.find((args) => args[0] === "[Overseer] Initialized");
    expect(initialized?.[1]).toMatchObject({ dsn: "invalid" });
    const text = consoleText(spies);
    for (const secret of ["alice", "hunter2", "secret-value", "key=", "@", "ingest.example.test"]) expect(text).not.toContain(secret);
  });
});

describe("getDsn()", () => {
  it("is empty for an invalid DSN and the DSN as given for a valid one", () => {
    spyConsole();
    Root.init({ dsn: BAD, clientKey: "osk_test" });
    expect(Root.getDsn()).toBe("");
    expect(Root.getClient()?.getIngestUrl()).toBe("");
    Root.close();
    Root.init({ dsn: GOOD, clientKey: "osk_test" });
    expect(Root.getDsn()).toBe(GOOD);
  });
});

describe("a DSN without a scheme", () => {
  beforeEach(() => {
    spyConsole();
  });

  it("replay: starts nothing and uploads nothing over 30 minutes", async () => {
    Root.init({ dsn: BAD, clientKey: "osk_test", replaysOnErrorSampleRate: 1, replaysSessionSampleRate: 1 });
    expect(startReplay()).toBeNull();
    await flushReplay();
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    await flushReplay();
    expect(fetchCalls).toEqual([]);
  });

  it("verify: fails in one sentence, sends nothing and does not throw", async () => {
    const result = await verify({ dsn: BAD, clientKey: "osk_test" });
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secret-value");
    expect(fetchCalls).toEqual([]);
  });

  it("tracing: the app's own fetch goes through, and nothing is sent to anything built from the DSN", async () => {
    Root.init({ dsn: BAD, clientKey: "osk_test", includeSourceContext: false });
    teardown.push(instrumentFetch({ breadcrumbs: true }));
    await fetch(APP);
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(fetchCalls).toEqual([APP]);
  });
});

describe("a valid https DSN behaves as before", () => {
  it("replay: uploads to <dsn>/replay with the key", async () => {
    Root.init({ dsn: GOOD, clientKey: "osk_test", replaysOnErrorSampleRate: 1, replaysSessionSampleRate: 0 });
    expect(startReplay()).toBeTruthy();
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(1000);
    await flushReplay();
    expect(fetchCalls.length).toBeGreaterThan(0);
    expect(new Set(fetchCalls)).toEqual(new Set([`${GOOD}/replay`]));
  });

  it("verify: posts its one event to <dsn>/ingest", async () => {
    const result = await verify({ dsn: GOOD, clientKey: "osk_test" });
    expect(result.success).toBe(true);
    expect(fetchCalls).toEqual([`${GOOD}/ingest`]);
  });

  it("tracing: the app's request is a breadcrumb and the SDK's own endpoints are not", async () => {
    const events: Root.OverseerEvent[] = [];
    Root.init({ dsn: GOOD, clientKey: "osk_test", includeSourceContext: false, beforeSend: (e) => (events.push(e), null) });
    teardown.push(instrumentFetch({ breadcrumbs: true }));
    await fetch(APP);
    for (const own of [`${GOOD}/ingest`, `${GOOD}/replay`, `${GOOD}/feedback`, `${GOOD}/patches/manifest`]) await fetch(own, { method: "POST" });
    Root.captureException(new Error("x"));
    const urls = (events.at(-1)!.breadcrumbs ?? []).filter((c) => c.category === "fetch").map((c) => JSON.stringify(c.data));
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("app.example.test");
  });
});

// @vitest-environment jsdom
/**
 * A captured message carries the request an error carries, and names a replay only when that replay uploads: never an
 * on-error buffer, which only an error sends. `fetch` is stubbed, the clock is fake where a replay records.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const DSN = "https://ingest.example.test/api/overseer";
const REPLAY_URL = `${DSN}/replay`;

type Call = { url: string; body: any };
let calls: Call[];

const replayCalls = () => calls.filter((c) => c.url === REPLAY_URL);
const events = (): any[] => calls.flatMap((c) => (c.url === REPLAY_URL ? [] : (c.body.events ?? []).map((w: any) => (w.event ? { type: w.type, ...w.event } : w))));
const last = (type: string) => events().filter((e) => e.type === type).pop();

beforeEach(() => {
  calls = [];
  vi.resetModules();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ stored: true }), { status: 202 });
    }),
  );
  window.sessionStorage.clear();
  window.localStorage.clear();
});

afterEach(async () => {
  (await import("../../replay/index")).stopReplay();
  (await import("../index")).close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function load(config: Record<string, unknown> = {}) {
  const overseer = await import("../index");
  const scope = await import("../request-scope");
  overseer.init({ dsn: DSN, clientKey: "osk_test", rateLimit: false, includeSourceContext: false, ...config });
  return { overseer, scope };
}

const hook = (extra: Record<string, unknown>) => ({ getReplayId: () => "rp_buffer", onError: () => {}, onFeedback: () => null, ...extra }) as any;

describe("request", () => {
  it("a message inside a request scope carries its url (no query) and method, as an error does", async () => {
    const { overseer, scope } = await load();
    scope.withRequestScope(scope.requestScopeFrom({ url: "https://shop.example.com/orders/7?token=x", method: "POST" }), () => {
      overseer.captureMessage("m");
      overseer.captureException(new Error("e"));
    });
    await overseer.flush();
    expect(last("message").request).toEqual({ url: "https://shop.example.com/orders/7", method: "POST" });
    expect(last("message").request).toEqual(last("error").request);
  });

  it("outside any scope in Node, no request key", async () => {
    vi.stubGlobal("window", undefined);
    vi.stubGlobal("document", undefined);
    const { overseer } = await load();
    overseer.captureMessage("m");
    await overseer.flush();
    expect("request" in last("message")).toBe(false);
  });
});

describe("replay link", () => {
  it("a session-mode hook links the message in tags and contexts", async () => {
    const { overseer } = await load();
    overseer.getClient()!.setReplayHook(hook({ getUploadingReplayId: () => "rp_session" }));
    overseer.captureMessage("m");
    await overseer.flush();
    expect(last("message").tags.replay_id).toBe("rp_session");
    expect(last("message").contexts.replay.replay_id).toBe("rp_session");
  });

  it("a hook without getUploadingReplayId leaves the message unlinked and throws nothing", async () => {
    const { overseer } = await load();
    overseer.getClient()!.setReplayHook(hook({}));
    expect(() => overseer.captureMessage("m")).not.toThrow();
    await overseer.flush();
    expect(last("message").tags?.replay_id).toBeUndefined();
    expect(last("message").contexts?.replay).toBeUndefined();
  });

  it("a hook that throws leaves the message unlinked and sent", async () => {
    const { overseer } = await load();
    overseer.getClient()!.setReplayHook(hook({ getUploadingReplayId: () => { throw new Error("x"); } }));
    overseer.captureMessage("m");
    await overseer.flush();
    expect(last("message").tags?.replay_id).toBeUndefined();
  });

  it("an on-error buffer is not linked by a message, uploads nothing, and an error still uploads and links it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
    const { overseer } = await load();
    const replay = await import("../../replay/index");
    const id = replay.startReplay({ sessionSampleRate: 0, errorSampleRate: 1 } as any);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(id).toBeTruthy();

    overseer.captureMessage("m");
    await vi.advanceTimersByTimeAsync(0);
    await overseer.flush();
    expect(last("message").tags?.replay_id).toBeUndefined();
    expect(last("message").contexts?.replay).toBeUndefined();
    expect(replayCalls()).toHaveLength(0);

    overseer.captureException(new Error("boom"));
    await vi.advanceTimersByTimeAsync(0);
    await overseer.flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(replayCalls().length).toBeGreaterThan(0);
    expect(last("error").tags.replay_id).toBe(id);
  });
});

describe("replay link through a real recorder", () => {
  const FAKE = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] as const;

  async function record(rates: { sessionSampleRate: number; errorSampleRate: number }, config: Record<string, unknown> = {}) {
    vi.useFakeTimers({ toFake: [...FAKE] });
    const loaded = await load();
    const replay = await import("../../replay/index");
    const id = replay.startReplay({ ...rates, ...config } as any);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(id).toBeTruthy();
    return { ...loaded, replay, id: id as string };
  }

  async function message(overseer: Awaited<ReturnType<typeof load>>["overseer"], text: string) {
    overseer.captureMessage(text);
    await vi.advanceTimersByTimeAsync(0);
    await overseer.flush();
    return events().filter((e) => e.type === "message" && e.message === text).pop();
  }

  it("a session-mode replay links the message by its own id", async () => {
    const { overseer, id } = await record({ sessionSampleRate: 1, errorSampleRate: 0 });
    const sent = await message(overseer, "m");
    expect(sent.tags.replay_id).toBe(id);
    expect(sent.contexts.replay.replay_id).toBe(id);
  });

  it("a message in the window after an error links the replay the buffer went up under, and none once the window ends", async () => {
    const { overseer, id } = await record({ sessionSampleRate: 0, errorSampleRate: 1 }, { postErrorDuration: 5_000 });
    overseer.captureException(new Error("boom"));
    await vi.advanceTimersByTimeAsync(0);
    await overseer.flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(replayCalls().length).toBeGreaterThan(0);

    const inside = await message(overseer, "inside");
    expect(inside.tags.replay_id).toBe(id);
    expect(inside.contexts.replay.replay_id).toBe(id);

    await vi.advanceTimersByTimeAsync(6_000);
    const after = await message(overseer, "after");
    expect(after.tags?.replay_id).toBeUndefined();
    expect(after.contexts?.replay).toBeUndefined();
  });

  it("a session replay whose uploads the server refused links no message", async () => {
    const answer = (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ stored: url !== REPLAY_URL }), { status: 202 });
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => answer(url, init)));
    const { overseer, replay, id } = await record({ sessionSampleRate: 1, errorSampleRate: 0 }, { firstSegmentDelay: 60_000 });
    // flushReplay resolves once the refusal is in; the recorder stops one timer turn later, which this test does not advance.
    await replay.flushReplay();
    expect(replayCalls().length).toBeGreaterThan(0);
    const sent = await message(overseer, "m");
    expect(id).toBeTruthy();
    expect(sent.tags?.replay_id).toBeUndefined();
    expect(sent.contexts?.replay).toBeUndefined();
  });
});

describe("console capture", () => {
  it("console.error carries the replay id of a session-mode hook", async () => {
    const browser = await import("../../browser/index");
    const overseer = await import("../index");
    browser.init({ dsn: DSN, clientKey: "osk_test", rateLimit: false, captureConsoleErrors: true } as any);
    overseer.getClient()!.setReplayHook(hook({ getUploadingReplayId: () => "rp_session" }));
    const quiet = vi.spyOn(console, "error");
    console.error("x");
    await overseer.flush();
    const msg = events().filter((e) => e.type === "message").pop();
    expect(msg.tags.replay_id).toBe("rp_session");
    quiet.mockRestore();
    browser.close?.();
  });
});

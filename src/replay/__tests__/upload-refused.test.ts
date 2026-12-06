// @vitest-environment jsdom
/**
 * A segment upload answered 401, 403 or 404 means the key is revoked or forbidden, or the server's replay door is off: no
 * later segment will be taken, so the session stops uploading and stops recording, as for a 202 `{ stored: false }`. Any
 * other status keeps its old meaning. `fetch` is stubbed, the clock is fake, rrweb is the real recorder.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REPLAY_URL = "https://ingest.example.test/api/overseer/replay";
const TEN_MINUTES = 10 * 60_000;

let status: number;
let body: string;
let uploads: number;

beforeEach(() => {
  uploads = 0;
  body = "{}";
  vi.resetModules();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === REPLAY_URL) uploads++;
      return new Response(body, { status });
    }),
  );
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  window.sessionStorage.clear();
  window.localStorage.clear();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Records a page that is clicked every 2 s for ten simulated minutes, on the recorder's own 5 s segment cadence. */
async function tenMinutes() {
  const { createReplayRecorder } = await import("../index");
  const recorder = createReplayRecorder({
    sessionSampleRate: 1,
    segmentDuration: 5_000,
    firstSegmentDelay: 1_000,
    upload: { url: REPLAY_URL, key: "osk_test" },
  });
  recorder.start();
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(0);
  for (let elapsed = 0; elapsed < TEN_MINUTES; elapsed += 2_000) {
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(2_000);
  }
  return recorder;
}

describe("a segment upload the server refuses for good", () => {
  it.each([401, 403, 404])("%i stops the uploads and the recording", async (code) => {
    status = code;
    const recorder = await tenMinutes();
    expect(uploads).toBeLessThanOrEqual(1);
    expect(uploads).toBeGreaterThanOrEqual(1);
    expect(recorder.isActive()).toBe(false);
  });

  it("logs the status in debug mode", async () => {
    status = 404;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { createReplayRecorder } = await import("../index");
    const recorder = createReplayRecorder({
      sessionSampleRate: 1,
      segmentDuration: 5_000,
      firstSegmentDelay: 1_000,
      upload: { url: REPLAY_URL, key: "osk_test", debug: true },
    });
    recorder.start();
    await vi.dynamicImportSettled();
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(log.mock.calls.filter((call) => String(call[1]).includes("answered 404: it takes no replay"))).toHaveLength(1);
  });

  it("a 202 { stored: false } still refuses", async () => {
    status = 202;
    body = JSON.stringify({ stored: false, reason: "payment_required" });
    const recorder = await tenMinutes();
    expect(uploads).toBe(1);
    expect(recorder.isActive()).toBe(false);
  });
});

describe("every other status keeps its meaning", () => {
  it("a 400 drops one segment and the recording goes on", async () => {
    status = 400;
    const recorder = await tenMinutes();
    expect(uploads).toBeGreaterThan(1);
    expect(recorder.isActive()).toBe(true);
    recorder.stop();
  });

  it("a 500 is retried and the recording goes on", async () => {
    status = 500;
    const recorder = await tenMinutes();
    expect(uploads).toBeGreaterThan(2);
    expect(recorder.isActive()).toBe(true);
    recorder.stop();
  });

  it("a 429 waits for the server and the recording goes on", async () => {
    status = 429;
    const recorder = await tenMinutes();
    expect(uploads).toBeGreaterThanOrEqual(1);
    expect(recorder.isActive()).toBe(true);
    recorder.stop();
  });

  it("a 413 on a segment is split, not refused", async () => {
    status = 413;
    const recorder = await tenMinutes();
    expect(uploads).toBeGreaterThan(1);
    expect(recorder.isActive()).toBe(true);
    recorder.stop();
  });
});

/** An event the client cut down to fit a request keeps the time it was queued, so the 24 hour expiry still applies to it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OverseerClient } from "../index";

let bodies: string[];

beforeEach(() => {
  vi.useFakeTimers();
  bodies = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      throw new TypeError("offline");
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function client() {
  const onDropped = vi.fn();
  const c = new OverseerClient({ clientKey: "osk_test", environment: "production", rateLimit: false, onDropped });
  c.init();
  return { c, onDropped };
}

describe("an event kept for retry after the network failed", () => {
  it("expires after 24 hours when it was cut down to fit the request", async () => {
    const { c, onDropped } = client();
    for (let i = 0; i < 20; i++) c.addBreadcrumb({ type: "log", message: `${i}:`.padEnd(15_000, "x") }); // about 300 KB
    const id = c.captureMessage("big");
    await vi.advanceTimersByTimeAsync(1100);
    expect(bodies.length).toBeGreaterThan(0);
    const sent = JSON.parse(bodies[0]).events[0];
    expect(sent.breadcrumbs.length).toBeGreaterThan(0);
    expect(sent.breadcrumbs.length).toBeLessThan(20);

    await vi.advanceTimersByTimeAsync(23 * 3_600_000);
    expect(onDropped).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * 3_600_000);
    expect(onDropped).toHaveBeenCalledTimes(1);
    expect(onDropped).toHaveBeenCalledWith({ events: 1, status: 0, reason: "expired", eventIds: [id] });
    c.close();
  });

  it("expires after 24 hours when it was small enough to be sent as it was", async () => {
    const { c, onDropped } = client();
    c.addBreadcrumb({ type: "log", message: "small" });
    const id = c.captureMessage("small");
    await vi.advanceTimersByTimeAsync(1100);
    expect(JSON.parse(bodies[0]).events[0].breadcrumbs).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(25 * 3_600_000);
    expect(onDropped).toHaveBeenCalledTimes(1);
    expect(onDropped).toHaveBeenCalledWith({ events: 1, status: 0, reason: "expired", eventIds: [id] });
    c.close();
  });
});

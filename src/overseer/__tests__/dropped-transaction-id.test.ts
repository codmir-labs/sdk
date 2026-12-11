/** `onDropped` names every dropped event in `eventIds`: an error or message by its `id`, a transaction by its `event_id`. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OverseerClient } from "../index";
import { MAX_QUEUED_TRANSACTIONS, MAX_QUEUE_SIZE } from "../transport";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 503 })));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const tx = (id: string) => ({
  type: "transaction" as const,
  event_id: id,
  trace_id: "a".repeat(32),
  span_id: "b".repeat(16),
  op: "http.server",
  name: "GET /api/orders",
  status: "ok" as const,
  start_timestamp: new Date().toISOString(),
  end_timestamp: new Date().toISOString(),
  spans: [],
});

function client() {
  const onDropped = vi.fn();
  const c = new OverseerClient({ clientKey: "osk_test", environment: "production", rateLimit: false, onDropped });
  c.init();
  return { c, onDropped };
}

describe("a dropped event's ids", () => {
  it("a transaction dropped for a full queue is named by its event_id", async () => {
    const { c, onDropped } = client();
    for (let i = 0; i < MAX_QUEUED_TRANSACTIONS; i++) c.captureTransaction(tx(`tx${i}`));
    await vi.advanceTimersByTimeAsync(1100);
    expect(onDropped).not.toHaveBeenCalled();
    c.captureTransaction(tx("tx-new"));
    expect(onDropped).toHaveBeenCalledTimes(1);
    expect(onDropped).toHaveBeenCalledWith({ events: 1, status: 0, reason: "queue_full", eventIds: ["tx0"] });
    c.close();
  });

  it("an error dropped the same way is still named by its id", async () => {
    const { c, onDropped } = client();
    const first = c.captureException(new Error("e0"));
    for (let i = 1; i < MAX_QUEUE_SIZE; i++) c.captureException(new Error(`e${i}`));
    await vi.advanceTimersByTimeAsync(1100);
    expect(onDropped).not.toHaveBeenCalled();
    c.captureException(new Error("one more"));
    expect(onDropped).toHaveBeenCalledTimes(1);
    expect(onDropped).toHaveBeenCalledWith({ events: 1, status: 0, reason: "queue_full", eventIds: [first] });
    c.close();
  });
});

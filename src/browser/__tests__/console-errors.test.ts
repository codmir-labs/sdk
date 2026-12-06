// @vitest-environment jsdom
/**
 * With `captureConsoleErrors` on, `console.error(err)` is an error event with the error's type and frames; any other
 * call is an error-level message written as the console prints it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Browser from "../index";

const INGEST = "https://ingest.example.test/api/overseer";

type Sent = {
  type: string;
  event: {
    message?: string;
    level?: string;
    exception?: { type: string; value: string; stacktrace?: unknown[]; mechanism?: { type: string; handled: boolean } };
    extra?: Record<string, unknown>;
  };
};

let sent: Sent[] = [];
let original: ReturnType<typeof vi.fn>;

beforeEach(() => {
  sent = [];
  original = vi.fn();
  console.error = original as unknown as typeof console.error;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      // An error is sent as `{ type: "error", event }`, a message flat.
      if (String(url).startsWith(INGEST)) {
        for (const e of JSON.parse(String(init.body)).events) sent.push(e.type === "error" ? e : { type: "message", event: e });
      }
      return new Response("{}", { status: 200 });
    }),
  );
});

afterEach(() => {
  Browser.close();
  vi.unstubAllGlobals();
});

async function run(captureConsoleErrors: boolean, call: () => void): Promise<Sent[]> {
  Browser.init({ dsn: INGEST, clientKey: "osk_test", captureConsoleErrors, trackConsole: false });
  call();
  await Browser.flush();
  return sent;
}

describe("captureConsoleErrors", () => {
  it("sends console.error(err) as one error event with its type, frames and console mechanism", async () => {
    const events = await run(true, () => console.error(new TypeError("bad input")));
    expect(events).toHaveLength(1);
    const { type, event } = events[0];
    expect(type).toBe("error");
    expect(event.exception?.type).toBe("TypeError");
    expect(event.exception?.stacktrace?.length).toBeGreaterThan(0);
    expect(event.exception?.mechanism).toEqual({ type: "console", handled: true });
    expect(event.level).toBe("error");
  });

  it("keeps the text of the whole call in extra.arguments", async () => {
    const events = await run(true, () => console.error("Save failed:", new RangeError("too big"), { id: 3 }));
    expect(events).toHaveLength(1);
    expect(events[0].event.exception?.type).toBe("RangeError");
    expect(events[0].event.extra?.arguments).toBe('Save failed: RangeError: too big {"id":3}');
  });

  it("captures an error from another realm as an error event", async () => {
    const foreign = { name: "TypeError", message: "from a frame", stack: "TypeError: from a frame\n    at f (https://app.example.test/a.js:1:1)" };
    Object.defineProperty(foreign, Symbol.toStringTag, { value: "Error" });
    expect(Object.prototype.toString.call(foreign)).toBe("[object Error]");
    expect(foreign instanceof Error).toBe(false);
    const events = await run(true, () => console.error(foreign));
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("error");
    expect(events[0].event.exception?.type).toBe("TypeError");
  });

  it("writes an object argument as JSON, not [object Object]", async () => {
    const events = await run(true, () => console.error("Checkout failed:", { orderId: 7 }));
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("message");
    expect(events[0].event.level).toBe("error");
    expect(events[0].event.message).toContain('{"orderId":7}');
    expect(events[0].event.message).not.toContain("[object Object]");
  });

  it("fills %s and %d, and %c drops its argument", async () => {
    const events = await run(true, () => {
      console.error("Failed %s for %d", "order", 7);
      console.error("%cStyled%c text", "color: red", "color: blue", "tail");
    });
    expect(events.map((e) => e.event.message)).toEqual(["Failed order for 7", "Styled text tail"]);
  });

  it("fills %i, %f, %o, %O, %j and %%", async () => {
    const events = await run(true, () => console.error("%i %f %o %O %j 100%% %s", "4.9", "1.5", { a: 1 }, [2], { b: 3 }));
    expect(events[0].event.message).toBe('4 1.5 {"a":1} [2] {"b":3} 100% %s');
  });

  it("sends nothing with captureConsoleErrors off", async () => {
    const events = await run(false, () => console.error(new Error("quiet"), "x"));
    expect(events).toHaveLength(0);
  });

  it("survives a cyclic object", async () => {
    const loop: Record<string, unknown> = { name: "loop" };
    loop.self = loop;
    const events = await run(true, () => console.error("cycle", loop));
    expect(events).toHaveLength(1);
    expect(events[0].event.message).toBe('cycle {"name":"loop","self":"[Circular]"}');
  });

  it("cuts a very large object to the cap", async () => {
    const events = await run(true, () => console.error("big", ...Array.from({ length: 6 }, () => ({ blob: "x".repeat(10_000) }))));
    expect(events).toHaveLength(1);
    const text = events[0].event.message ?? "";
    expect(text.length).toBe(2001);
  });

  it("cuts one large object to its own cap and keeps the arguments after it", async () => {
    const events = await run(true, () => console.error("Upload failed:", { blob: "x".repeat(10_000) }, "after the object"));
    expect(events).toHaveLength(1);
    const text = events[0].event.message ?? "";
    // `{"blob":"` is 9 characters of the 500 the object keeps, so 491 `x` remain, then the ellipsis.
    expect(text).toBe(`Upload failed: {"blob":"${"x".repeat(491)}… after the object`);
    expect(text).not.toContain("x".repeat(492));
    expect(text.endsWith("after the object")).toBe(true);
    expect(text.length).toBeLessThan(2000);
  });

  it("passes the same arguments to the original console.error", async () => {
    const err = new Error("kept");
    const obj = { a: 1 };
    await run(true, () => console.error("a", err, obj));
    expect(original).toHaveBeenCalledTimes(1);
    expect(original.mock.calls[0]).toEqual(["a", err, obj]);
    expect(original.mock.calls[0][1]).toBe(err);
  });
});

/**
 * `beforeSend(event, hint)`: the hint holds the thrown value and the default group key; a `"{{ default }}"` element of a
 * fingerprint stands for that key; `setFingerprint` sets a key for the client or one request. Read from the body `fetch` got.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OverseerClient, type BeforeSendHint, type OverseerConfig, type OverseerEvent } from "../index";
import { installRequestScopeStore, withRequestScope } from "../request-scope";

type WireError = { group: { fingerprint: string[]; legacyFingerprint?: string[] }; event: { fingerprint: string[]; message?: string } };

let bodies: string[];

beforeEach(() => {
  bodies = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, req: RequestInit) => {
      bodies.push(String(req.body));
      return new Response(JSON.stringify({ received: true }), { status: 200 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function client(config: Partial<OverseerConfig> = {}) {
  const c = new OverseerClient({ clientKey: "osk_test", environment: "test", includeSourceContext: false, rateLimit: false, ...config });
  c.init();
  return c;
}

async function sent(c: OverseerClient): Promise<WireError[]> {
  await c.flush();
  return bodies.flatMap((b) => (JSON.parse(b).events as Array<WireError & { type: string }>).filter((e) => e.type === "error"));
}

/** An error thrown at a fixed place, so its default key depends on `site` alone. */
const fail = (message: string, site = "checkout"): Error =>
  Object.assign(new Error(message), { stack: `Error: ${message}\n    at ${site} (/srv/app/src/${site}.js:10:5)` });

const scope = (url: string) => ({ url, method: "GET" });

describe("the beforeSend hint", () => {
  it("carries the thrown object and the default key that is sent", async () => {
    const calls: Array<[OverseerEvent, BeforeSendHint]> = [];
    const c = client({
      beforeSend: (event, hint) => {
        calls.push([event, hint]);
        return event;
      },
    });
    const err = Object.assign(fail("unique constraint failed"), { code: "P2002" });
    c.captureException(err);
    const [wire] = await sent(c);

    expect(calls).toHaveLength(1);
    const [event, hint] = calls[0]!;
    expect(hint.originalException).toBe(err);
    expect((hint.originalException as { code: string }).code).toBe("P2002");
    expect(hint.defaultFingerprint).toEqual(wire!.group.fingerprint);
    expect(event.fingerprint).toBeUndefined();
  });

  it("has no originalException for a message", async () => {
    let seen: BeforeSendHint | undefined;
    const c = client({
      beforeSend: (event, hint) => {
        seen = hint;
        return event;
      },
    });
    c.captureMessage("hello");
    await c.flush();
    expect(seen).toBeDefined();
    expect("originalException" in seen!).toBe(false);
  });

  it("still works for a hook that takes one argument", async () => {
    const c = client({ beforeSend: (event) => event });
    c.captureException(fail("boom"));
    expect(await sent(c)).toHaveLength(1);
  });
});

describe("the legacy key", () => {
  it("is sent when the hook leaves the fingerprint alone", async () => {
    const c = client({ beforeSend: (event) => event });
    c.captureException(fail("boom"));
    const [wire] = await sent(c);
    expect(wire!.group.legacyFingerprint).toBeDefined();
  });

  it("is not sent for a key the hook sets", async () => {
    const c = client({ beforeSend: (event) => ({ ...event, fingerprint: ["checkout"] }) });
    c.captureException(fail("boom"));
    const [wire] = await sent(c);
    expect(wire!.group.fingerprint).toEqual(["checkout"]);
    expect(wire!.group.legacyFingerprint).toBeUndefined();
  });

  it("is still sent for a key that is only the placeholder", async () => {
    const c = client({ beforeSend: (event) => ({ ...event, fingerprint: [" {{ default }} "] }) });
    c.captureException(fail("boom"));
    const [wire] = await sent(c);
    const defaultKey = wire!.group.fingerprint;
    expect(defaultKey).not.toContain("{{ default }}");
    expect(wire!.group.legacyFingerprint).toBeDefined();

    const plain = client();
    bodies = [];
    plain.captureException(fail("boom"));
    expect((await sent(plain))[0]!.group.fingerprint).toEqual(defaultKey);
  });
});

describe("the default placeholder", () => {
  it("expands in a hook's key, with one key per error and tenant", async () => {
    let hint: BeforeSendHint | undefined;
    const hints: BeforeSendHint[] = [];
    const c = client({
      beforeSend: (event, h) => {
        hint = h;
        hints.push(h);
        return { ...event, fingerprint: ["{{ default }}", "tenant-a"] };
      },
    });
    c.captureException(fail("first problem"));
    c.captureException(fail("second problem", "cart"));
    const wires = await sent(c);

    expect(wires).toHaveLength(2);
    expect(wires[0]!.group.fingerprint).toEqual([...hints[0]!.defaultFingerprint!, "tenant-a"]);
    expect(wires[1]!.group.fingerprint).toEqual([...hints[1]!.defaultFingerprint!, "tenant-a"]);
    expect(wires[0]!.group.fingerprint).not.toEqual(wires[1]!.group.fingerprint);
    for (const w of wires) {
      expect(w.group.fingerprint).not.toContain("{{ default }}");
      expect(w.event.fingerprint).not.toContain("{{ default }}");
      expect(w.group.legacyFingerprint).toBeUndefined();
    }
    expect(hint).toBeDefined();
  });

  it("expands in a capture context's key the same way", async () => {
    let defaultKey: string[] | undefined;
    const c = client({
      beforeSend: (event, h) => {
        defaultKey = h.defaultFingerprint;
        return event;
      },
    });
    c.captureException(fail("boom"), { fingerprint: ["{{ default }}", "x"] });
    const [wire] = await sent(c);
    expect(wire!.group.fingerprint).toEqual([...defaultKey!, "x"]);
  });

  it("is counted by the repeat cap as the expanded key", async () => {
    const c = client({ rateLimit: { perGroupPerMinute: 2, perMinute: 100 } });
    // Two different errors share a key only if the cap looked at the placeholder instead of the expanded key.
    c.captureException(fail("alpha"), { fingerprint: ["{{ default }}", "t"] });
    c.captureException(fail("beta", "cart"), { fingerprint: ["{{ default }}", "t"] });
    c.captureException(fail("alpha"), { fingerprint: ["{{ default }}", "t"] });
    c.captureException(fail("alpha"), { fingerprint: ["{{ default }}", "t"] });
    c.captureException(fail("beta", "cart"), { fingerprint: ["{{ default }}", "t"] });
    const wires = await sent(c);
    const alphas = wires.filter((w) => w.event.message === "alpha");
    const betas = wires.filter((w) => w.event.message === "beta");
    expect(alphas).toHaveLength(2);
    expect(betas).toHaveLength(2);
  });
});

describe("setFingerprint", () => {
  const defaultOf = async (make: (c: OverseerClient) => void): Promise<string[]> => {
    bodies = [];
    const c = client();
    make(c);
    return (await sent(c))[0]!.group.fingerprint;
  };

  it("applies to its own request only", async () => {
    installRequestScopeStore();
    const c = client();
    const base = await defaultOf((x) => x.captureException(fail("boom")));
    bodies = [];
    const gate = Promise.resolve();
    await Promise.all([
      withRequestScope(scope("/a"), async () => {
        c.setFingerprint(["billing"]);
        await gate;
        c.captureException(fail("boom"));
      }),
      withRequestScope(scope("/b"), async () => {
        await gate;
        c.captureException(fail("boom"));
      }),
    ]);
    c.captureException(fail("boom"));
    const wires = await sent(c);

    expect(wires).toHaveLength(3);
    expect(wires.filter((w) => w.group.fingerprint.join() === "billing")).toHaveLength(1);
    expect(wires.filter((w) => w.group.fingerprint.join() === base.join())).toHaveLength(2);
  });

  it("sets the client's key outside a request, and null clears it", async () => {
    const c = client();
    c.setFingerprint(["client-key"]);
    c.captureException(fail("one"));
    c.setFingerprint(null);
    c.captureException(fail("two"));
    const wires = await sent(c);
    expect(wires[0]!.group.fingerprint).toEqual(["client-key"]);
    expect(wires[1]!.group.fingerprint).not.toEqual(["client-key"]);
    expect(wires[1]!.group.legacyFingerprint).toBeDefined();
  });

  it("clears a request's key with null", async () => {
    const c = client();
    c.setFingerprint(["client-key"]);
    withRequestScope(scope("/a"), () => {
      c.setFingerprint(["request-key"]);
      c.captureException(fail("one"));
      c.setFingerprint(null);
      c.captureException(fail("two"));
    });
    const wires = await sent(c);
    expect(wires[0]!.group.fingerprint).toEqual(["request-key"]);
    expect(wires[1]!.group.fingerprint).toEqual(["client-key"]);
  });

  it("leaves the client's key alone when set inside a request", async () => {
    const c = client();
    withRequestScope(scope("/a"), () => c.setFingerprint(["request-key"]));
    c.captureException(fail("outside"));
    const [wire] = await sent(c);
    expect(wire!.group.fingerprint).not.toEqual(["request-key"]);
  });

  it("loses to a capture context's key, and the hook sees it and can replace it", async () => {
    const seen: Array<string[] | undefined> = [];
    const c = client({
      beforeSend: (event) => {
        seen.push(event.fingerprint);
        return event.message === "replaced" ? { ...event, fingerprint: ["hook-key"] } : event;
      },
    });
    c.setFingerprint(["client-key"]);
    withRequestScope(scope("/a"), () => {
      c.setFingerprint(["request-key"]);
      c.captureException(fail("ctx"), { fingerprint: ["context-key"] });
      c.captureException(fail("scope"));
      c.captureException(fail("replaced"));
    });
    const wires = await sent(c);
    expect(seen).toEqual([["context-key"], ["request-key"], ["request-key"]]);
    expect(wires.map((w) => w.group.fingerprint)).toEqual([["context-key"], ["request-key"], ["hook-key"]]);
  });

  it("can be extended with the placeholder", async () => {
    const c = client();
    c.setFingerprint(["{{ default }}", "tenant-a"]);
    c.captureException(fail("boom"));
    const [wire] = await sent(c);
    const base = await defaultOf((x) => x.captureException(fail("boom")));
    expect(wire!.group.fingerprint).toEqual([...base, "tenant-a"]);
  });

  it("is not grown by a hook that edits event.fingerprint in place", async () => {
    installRequestScopeStore();
    const push = (event: OverseerEvent) => {
      event.fingerprint?.push("tenant-a");
      return event;
    };
    const c = client({ beforeSend: push });
    c.setFingerprint(["billing"]);
    c.captureException(fail("one"));
    c.captureException(fail("two"));
    expect((await sent(c)).map((w) => w.group.fingerprint)).toEqual([
      ["billing", "tenant-a"],
      ["billing", "tenant-a"],
    ]);

    bodies = [];
    const r = client({ beforeSend: push });
    await withRequestScope(scope("/a"), async () => {
      r.setFingerprint(["billing"]);
      r.captureException(fail("one"));
      r.captureException(fail("two"));
    });
    expect((await sent(r)).map((w) => w.group.fingerprint)).toEqual([
      ["billing", "tenant-a"],
      ["billing", "tenant-a"],
    ]);
  });
});

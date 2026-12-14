// @vitest-environment jsdom
/**
 * The privacy filter fails closed: when a step that covers an event throws, the event is dropped, never uploaded as the
 * page wrote it, and nothing is thrown into the page. Each cover step is made to throw here, on the filter directly and,
 * for a snapshot, through the real recorder with `fetch` stubbed and rrweb loaded through the real dynamic import.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposedPrivacyFilter } from "../composed-privacy";

const DSN = "https://ingest.example.test/api/overseer";
const REPLAY_URL = `${DSN}/replay`;
const SECRET = "secret-page-text-zzz";

type Call = { url: string; raw: string };
let calls: Call[];

const replayCalls = () => calls.filter((c) => c.url === REPLAY_URL);
const uploaded = () => replayCalls().map((c) => c.raw).join("\n");

beforeEach(() => {
  calls = [];
  vi.resetModules();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, raw: String(init.body) });
      return new Response(JSON.stringify({ stored: true }), { status: 202 });
    }),
  );
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

afterEach(async () => {
  const replay = await import("../index");
  replay.stopReplay();
  const overseer = await import("../../overseer/index");
  overseer.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const settle = async () => {
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(0);
};

/** Records a session with the real recorder; `break_` runs after the modules load and before the recorder starts. */
async function record(setup: () => void, break_: () => Promise<void> | void, debug: boolean) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  setup();
  await break_();
  const overseer = await import("../../overseer/index");
  const replay = await import("../index");
  overseer.init({ dsn: DSN, clientKey: "osk_test", environment: "production", release: "1.2.3", replaysSessionSampleRate: 1 });
  replay.startReplay({ privacy: {}, upload: { url: REPLAY_URL, key: "osk_test", debug } } as never);
  await settle();
  document.getElementById("later")?.setAttribute("title", `${SECRET}-changed`);
  await vi.advanceTimersByTimeAsync(0);
  document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await vi.advanceTimersByTimeAsync(30_000);
  return uploaded();
}

const PAGE = `<div data-private><p id="later">${SECRET}</p><option value="${SECRET}-v">${SECRET}</option></div>`;

// ---- the filter on its own ----------------------------------------------------------------------------------------

const live = new Map<number, Node>();
let drops: unknown[];
let getNode: (id: number) => Node | null;

const make = () =>
  new ComposedPrivacyFilter({
    maskSelector: "[data-private]",
    blockSelector: "[data-codmir-block]",
    getNode: (id) => getNode(id),
    onDrop: (error) => drops.push(error),
  });

function element(html: string): Element {
  const holder = document.createElement("div");
  holder.innerHTML = html;
  document.body.appendChild(holder);
  return holder.firstElementChild as Element;
}

/** Compared with `=== null`, so a failing row never prints an event whose getter throws. */
const explode = () => {
  throw new Error("cover step failed");
};

/** A serialized node whose attributes cannot be read. */
const broken = (extra: object = {}) => ({
  id: 9,
  type: 2,
  tagName: "span",
  get attributes(): Record<string, unknown> {
    return explode();
  },
  childNodes: [{ id: 10, type: 3, textContent: SECRET }],
  ...extra,
});

const mutation = (data: object) => ({ type: 3, timestamp: 1, data: { source: 0, adds: [], texts: [], attributes: [], removes: [], ...data } }) as never;

beforeEach(() => {
  live.clear();
  drops = [];
  getNode = (id) => live.get(id) ?? null;
});

describe("a cover step that throws drops the event", () => {
  it("(a) drops a full snapshot whose cover throws", () => {
    live.set(2, element("<div data-private></div>"));
    const snapshot = { type: 2, timestamp: 1, data: { node: { id: 1, type: 0, childNodes: [{ id: 2, type: 2, tagName: "div", attributes: {}, childNodes: [broken()] }] } } } as never;
    expect(make().apply(snapshot) === null).toBe(true);
  });

  it("(b) drops a mutation whose add cannot be covered", () => {
    live.set(2, element("<div data-private></div>"));
    expect(make().apply(mutation({ adds: [{ parentId: 2, node: broken() }] })) === null).toBe(true);
  });

  it("(c) drops an attribute change under a mask that cannot be covered", () => {
    const input = element(`<div data-private><input id="i"></div>`).querySelector("input")!;
    vi.spyOn(input, "getAttribute").mockImplementation(explode);
    live.set(3, input);
    expect(make().apply(mutation({ attributes: [{ id: 3, attributes: { value: SECRET } }] })) === null).toBe(true);
  });

  it("(d) drops a token meta content change that cannot be blanked", () => {
    const meta = element(`<meta name="other" content="x">`);
    vi.spyOn(meta, "getAttribute").mockImplementation(explode);
    live.set(4, meta);
    expect(make().apply(mutation({ attributes: [{ id: 4, attributes: { content: SECRET } }] })) === null).toBe(true);
  });

  it("(e1) drops an incremental event whose mirror throws", () => {
    let calls = 0;
    getNode = () => {
      // only the first look-up throws, so the event is dropped by that step and not by a later one
      if (calls++ === 0) throw new Error("mirror failed");
      return element("<input>");
    };
    expect(make().apply({ type: 3, timestamp: 1, data: { source: 5, id: 7, text: SECRET } } as never) === null).toBe(true);
  });

  it("(e2) drops an incremental event whose scope cannot be worked out", () => {
    const input = element("<input>");
    vi.spyOn(input, "matches").mockImplementation(explode);
    live.set(7, input);
    expect(make().apply({ type: 3, timestamp: 1, data: { source: 5, id: 7, text: SECRET } } as never) === null).toBe(true);
  });

  it("(f) drops the event whatever is thrown, an Error or not, and reports what was thrown", () => {
    for (const thrown of ["mirror failed", 42, { code: 7 }, null, undefined]) {
      drops = [];
      getNode = () => {
        throw thrown;
      };
      expect(make().apply({ type: 3, timestamp: 1, data: { source: 5, id: 7, text: SECRET } } as never) === null).toBe(true);
      expect(drops).toEqual([thrown]);
    }
  });

  it("does not throw into the caller, and clears the memo for the next event", () => {
    const filter = make();
    const input = element(`<div data-private><input></div>`).querySelector("input")!;
    live.set(3, input);
    const bad = mutation({ adds: [{ parentId: 3, node: broken() }] });
    expect(() => filter.apply(bad)).not.toThrow();
    expect((filter as unknown as { memo: unknown }).memo === null).toBe(true);
    // the next event is worked out afresh, not from the failed one's memo
    live.set(3, element("<input>"));
    const text = mutation({ texts: [{ id: 3, value: "plain" }] });
    expect(filter.apply(text)).toBe(text);
  });
});

describe("what is reported", () => {
  it("reports the first drop only, with the error", () => {
    const filter = make();
    live.set(2, element("<div data-private></div>"));
    for (let i = 0; i < 5; i++) expect(filter.apply(mutation({ adds: [{ parentId: 2, node: broken() }] })) === null).toBe(true);
    expect(drops).toHaveLength(1);
    expect((drops[0] as Error).message).toBe("cover step failed");
  });

  it("still drops the event when the report itself throws", () => {
    const filter = new ComposedPrivacyFilter({ getNode, onDrop: explode });
    expect(filter.apply(mutation({ adds: [{ parentId: 2, node: broken() }] })) === null).toBe(true);
  });
});

describe("nothing else moved", () => {
  const optionSnapshot = (value: string) =>
    ({ type: 2, timestamp: 1, data: { node: { id: 1, type: 0, childNodes: [{ id: 2, type: 2, tagName: "option", attributes: { value }, childNodes: [] }] } } }) as never;

  it("covers a snapshot under a mask as before", () => {
    live.set(2, element(`<div data-private><option>x</option></div>`).firstElementChild!);
    const out = make().apply(optionSnapshot("secretvalue")) as any;
    expect(out.data.node.childNodes[0].attributes.value).toBe("***********");
    expect(drops).toEqual([]);
  });

  it("covers an add and a text change under a mask as before", () => {
    live.set(2, element("<div data-private></div>"));
    live.set(3, element("<div data-private></div>").appendChild(document.createElement("b")));
    const out = make().apply(
      mutation({
        adds: [{ parentId: 2, node: { id: 5, type: 3, textContent: "two words" } }],
        texts: [{ id: 3, value: "ab cd" }],
      }),
    ) as any;
    expect(out.data.adds[0].node.textContent).toBe("*** *****");
    expect(out.data.texts[0].value).toBe("** **");
  });

  it("masks the text of a node whose parent cannot be read, the one step that fails open to a mask", () => {
    const text = element(`<div data-private><b>t</b></div>`).querySelector("b")!.firstChild!;
    let looks = 0;
    getNode = () => {
      // the first look-up finds the scope; the second, for the style or script check, gets a node whose parent throws
      if (looks++ === 0) return text;
      return Object.defineProperty({}, "parentNode", { get: explode }) as Node;
    };
    const out = make().apply(mutation({ texts: [{ id: 3, value: "ab cd" }] })) as any;
    expect(out.data.texts[0].value).toBe("** **");
    expect(drops).toEqual([]);
  });

  it("returns the very same event when nothing changes", () => {
    live.set(2, element("<div></div>"));
    const snapshot = optionSnapshot("plain");
    expect(make().apply(snapshot)).toBe(snapshot);
    const change = mutation({ attributes: [{ id: 2, attributes: { class: "a" } }] });
    expect(make().apply(change)).toBe(change);
  });

  it("still takes a blocked subtree out", () => {
    live.set(2, element("<div data-codmir-block></div>"));
    const out = make().apply(mutation({ adds: [{ parentId: 2, node: { id: 5, type: 3, textContent: SECRET } }], removes: [{ parentId: 1, id: 8 }] })) as any;
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(out.data.adds).toEqual([]);
    const input = { type: 3, timestamp: 1, data: { source: 5, id: 2, text: SECRET } } as never;
    expect(make().apply(input) === null).toBe(true);
    expect(drops).toEqual([]);
  });
});

// ---- through the recorder -----------------------------------------------------------------------------------------

describe("through the recorder", () => {
  it("uploads none of the page's text when the cover of a snapshot throws", async () => {
    const text = await record(
      () => {
        document.body.innerHTML = PAGE;
      },
      async () => {
        const mod = await import("../composed-privacy");
        vi.spyOn(mod.ComposedPrivacyFilter.prototype as any, "coverNode").mockImplementation(explode);
      },
      false,
    );
    expect(replayCalls().length).toBeGreaterThan(0);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(`"type":2,"data":{"node"`);
  });

  it("uploads a normal snapshot masked as before", async () => {
    const text = await record(
      () => {
        document.body.innerHTML = PAGE;
      },
      () => {},
      false,
    );
    expect(text).not.toContain(SECRET);
    expect(text).toContain(`"value":"${"*".repeat(SECRET.length + 2)}"`);
    expect(text).toContain("*".repeat(SECRET.length));
  });

  describe("the debug line", () => {
    const failing = async () => {
      const mod = await import("../composed-privacy");
      vi.spyOn(mod.ComposedPrivacyFilter.prototype as any, "scopeOf").mockImplementation(explode);
    };

    it("logs one line for many dropped events with upload.debug on, with no page content", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const text = await record(() => (document.body.innerHTML = PAGE), failing, true);
      expect(text).not.toContain(SECRET);
      const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("privacy filter"));
      expect(lines).toEqual(["[Overseer replay] the privacy filter dropped an event after an error: cover step failed"]);
      expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
    });

    it("logs nothing with upload.debug off", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      await record(() => (document.body.innerHTML = PAGE), failing, false);
      expect(log).not.toHaveBeenCalled();
    });
  });
});

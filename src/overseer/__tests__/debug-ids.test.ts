/**
 * Error events carry the debug ids of the stamped bundles in their stack: `debug_meta.images`, one per stamped file, read
 * from the registry `codmir-sourcemaps inject` leaves at runtime (`globalThis.__codmirDebugIds`, stack string to id).
 */
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { injectDir } from "../../sourcemaps/inject";
import { commentId, put, sourceMap, tempDir } from "../../sourcemaps/__tests__/helpers";
import { debugIdsByFile, debugMetaFor } from "../debug-ids";
import { OverseerClient, type OverseerConfig, type OverseerEvent } from "../index";
import { scrubEvent } from "../scrub-text";
import { toWireEvent } from "../transport";

const KEY = "__codmirDebugIds";
const g = globalThis as Record<string, unknown>;
const requireFile = createRequire(import.meta.url);

const ID_A = "3f2a9c1e-8b7d-4e6f-a5b4-c3d2e1f0a9b8";
const ID_B = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

type Sent = { type?: string; event?: { debug_meta?: unknown }; group?: Record<string, unknown>; debug_meta?: unknown };

let bodies: string[] = [];
let saved: PropertyDescriptor | undefined;
const clients: OverseerClient[] = [];

beforeEach(() => {
  bodies = [];
  saved = Object.getOwnPropertyDescriptor(globalThis, KEY);
  delete g[KEY];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Response("{}", { status: 200 });
    }),
  );
});

afterEach(() => {
  for (const c of clients.splice(0)) c.close();
  vi.unstubAllGlobals();
  delete g[KEY];
  if (saved) Object.defineProperty(globalThis, KEY, saved);
});

function client(config: Partial<OverseerConfig> = {}): OverseerClient {
  const c = new OverseerClient({ clientKey: "osk_test", includeSourceContext: false, rateLimit: false, ...config });
  c.init();
  clients.push(c);
  return c;
}

async function sent(c: OverseerClient): Promise<Sent[]> {
  await c.flush();
  return bodies.flatMap((b) => (JSON.parse(b) as { events: Sent[] }).events);
}

/** What the snippet records for a file that runs: a stack whose first frame is the file itself. */
const keyFor = (file: string): string => `Error\n    at ${file}:1:240\n    at Object.<anonymous> (node:internal/modules/cjs/loader:1:1)`;
const register = (entries: Record<string, unknown>): void => void (g[KEY] = entries);
const errorIn = (...files: string[]): Error => Object.assign(new Error("boom"), { stack: `Error: boom\n${files.map((f, i) => `    at fn${i} (${f}:${i + 10}:5)`).join("\n")}` });

async function imagesOf(error: Error): Promise<unknown> {
  const c = client();
  c.captureException(error);
  const [entry] = await sent(c);
  return entry?.event?.debug_meta;
}

describe("a stamped file in Node", () => {
  it("its error carries the file's debug id, named as the event's own frame names the file", async () => {
    const dir = tempDir();
    put(dir, "main.js", 'function boom() { throw new Error("stamped boom"); }\nmodule.exports = { boom };\n');
    put(dir, "main.js.map", sourceMap({ file: "main.js" }));
    injectDir(dir);
    const id = commentId(requireText(dir, "main.js"))!;
    const path = `${dir}/main.js`;
    const mod = requireFile(path) as { boom(): never };
    let thrown: unknown;
    try {
      mod.boom();
    } catch (err) {
      thrown = err;
    }
    const c = client();
    c.captureException(thrown);
    const [entry] = await sent(c);
    const frames = (entry!.event as { exception: { stacktrace: Array<{ filename?: string }> } }).exception.stacktrace;
    const file = frames.find((f) => f.filename?.endsWith("main.js"))?.filename;
    expect(file).toBeTruthy();
    expect(entry!.event!.debug_meta).toEqual({ images: [{ type: "sourcemap", code_file: file, debug_id: id }] });
  });

  it("an error thrown in one stamped file with a cause from another gives both images, the top one first", async () => {
    const dir = tempDir();
    for (const name of ["a", "b"]) put(dir, `${name}.js.map`, sourceMap({ file: `${name}.js` }));
    put(dir, "b.js", 'exports.fail = function fail() { throw new Error("inner"); };\n');
    put(dir, "a.js", 'const b = require("./b.js");\nexports.run = function run() { try { b.fail(); } catch (e) { throw new Error("outer", { cause: e }); } };\n');
    injectDir(dir);
    const idA = commentId(requireText(dir, "a.js"))!;
    const idB = commentId(requireText(dir, "b.js"))!;
    const a = requireFile(`${dir}/a.js`) as { run(): never };
    let thrown: unknown;
    try {
      a.run();
    } catch (err) {
      thrown = err;
    }
    const c = client();
    c.captureException(thrown);
    const [entry] = await sent(c);
    expect(entry!.event!.debug_meta).toEqual({
      images: [
        { type: "sourcemap", code_file: `${dir}/a.js`, debug_id: idA },
        { type: "sourcemap", code_file: `${dir}/b.js`, debug_id: idB },
      ],
    });
  });
});

function requireText(dir: string, name: string): string {
  return requireFile("node:fs").readFileSync(`${dir}/${name}`, "utf8") as string;
}

describe("no registry, no match", () => {
  it.each([
    ["no global", undefined],
    ["an empty registry", {}],
    ["keys that match no frame", { [keyFor("/srv/other/file.js")]: ID_A }],
  ])("%s: the event has no debug_meta key", async (_name, registry) => {
    if (registry) register(registry);
    const c = client();
    c.captureException(errorIn("/srv/app/main.js"));
    const [entry] = await sent(c);
    expect(entry!.type).toBe("error");
    expect("debug_meta" in entry!.event!).toBe(false);
    expect("debug_meta" in entry!).toBe(false);
  });
});

describe("browser-shaped registry keys", () => {
  const URL_WITH_QUERY = "https://app.example/assets/main-3f2a.js?v=3";
  const BARE = "https://app.example/assets/main-3f2a.js";
  const keys: Record<string, string> = {
    chrome: `Error\n    at ${URL_WITH_QUERY}:1:2210\n    at https://app.example/index.html:5:1`,
    firefox: `@${URL_WITH_QUERY}:1:2210\n@https://app.example/index.html:5:1\n`,
    safari: `global code@${URL_WITH_QUERY}:1:2210\n`,
  };
  it.each(Object.entries(keys))("%s: a frame of the file matches and code_file has no query", async (_name, key) => {
    register({ [key]: ID_A });
    expect(debugIdsByFile().get(BARE)).toBe(ID_A);
    expect(await imagesOf(errorIn(`${URL_WITH_QUERY}`))).toEqual({ images: [{ type: "sourcemap", code_file: BARE, debug_id: ID_A }] });
  });
});

describe("a registry any script can write", () => {
  it("ignores an uppercase id, a non-UUID, a non-string value and a key with no frame, and keeps the valid one", async () => {
    register({
      [keyFor("/srv/app/upper.js")]: ID_A.toUpperCase(),
      [keyFor("/srv/app/short.js")]: "3f2a9c1e",
      [keyFor("/srv/app/number.js")]: 42,
      [keyFor("/srv/app/object.js")]: { id: ID_A },
      "nothing to parse here": ID_A,
      [keyFor("/srv/app/good.js")]: ID_B,
    });
    expect([...debugIdsByFile().keys()]).toEqual(["/srv/app/good.js"]);
    const meta = await imagesOf(errorIn("/srv/app/upper.js", "/srv/app/short.js", "/srv/app/number.js", "/srv/app/object.js", "/srv/app/good.js"));
    expect(meta).toEqual({ images: [{ type: "sourcemap", code_file: "/srv/app/good.js", debug_id: ID_B }] });
  });

  it.each([
    ["a getter that throws", () => Object.defineProperty(globalThis, KEY, { configurable: true, get: () => { throw new Error("no"); } })],
    ["a proxy that throws", () => void (g[KEY] = new Proxy({}, { ownKeys: () => { throw new Error("no"); }, get: () => { throw new Error("no"); } }))],
    ["a string", () => void (g[KEY] = "not a registry")],
    ["null", () => void (g[KEY] = null)],
    ["a frozen registry", () => void (g[KEY] = Object.freeze({ [keyFor("/srv/app/x.js")]: ID_A }))],
  ])("%s: the event is still sent, and without debug_meta unless the registry is readable", async (name, setUp) => {
    setUp();
    expect(() => debugIdsByFile()).not.toThrow();
    const meta = await imagesOf(errorIn("/srv/app/x.js"));
    if (name === "a frozen registry") expect(meta).toEqual({ images: [{ type: "sourcemap", code_file: "/srv/app/x.js", debug_id: ID_A }] });
    else expect(meta).toBeUndefined();
    expect(bodies).toHaveLength(1);
  });

  it("a value whose getter throws costs only that entry", async () => {
    const reg: Record<string, unknown> = { [keyFor("/srv/app/good.js")]: ID_A };
    Object.defineProperty(reg, keyFor("/srv/app/bad.js"), { enumerable: true, get: () => { throw new Error("no"); } });
    register(reg);
    expect([...debugIdsByFile().keys()]).toEqual(["/srv/app/good.js"]);
  });
});

describe("lazy chunks", () => {
  it("an event after a chunk loaded carries that chunk's image; the earlier event did not", async () => {
    const reg: Record<string, string> = { [keyFor("/srv/app/a.js")]: ID_A };
    register(reg);
    const c = client();
    c.captureException(errorIn("/srv/app/a.js", "/srv/app/b.js"));
    reg[keyFor("/srv/app/b.js")] = ID_B;
    c.captureException(errorIn("/srv/app/b.js"));
    const [first, second] = await sent(c);
    expect(first!.event!.debug_meta).toEqual({ images: [{ type: "sourcemap", code_file: "/srv/app/a.js", debug_id: ID_A }] });
    expect(second!.event!.debug_meta).toEqual({ images: [{ type: "sourcemap", code_file: "/srv/app/b.js", debug_id: ID_B }] });
  });
});

describe("caps", () => {
  it("101 stamped files in one stack give 100 images, the first 100 in frame order", async () => {
    const files = Array.from({ length: 101 }, (_, i) => `https://app.example/chunk-${i}.js`);
    register(Object.fromEntries(files.map((f, i) => [keyFor(f), `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`])));
    const meta = (await imagesOf(errorIn(...files))) as { images: Array<{ code_file: string }> };
    expect(meta.images).toHaveLength(100);
    expect(meta.images.map((i) => i.code_file)).toEqual(files.slice(0, 100));
  });

  it("skips a code_file over 2048 characters and keeps the rest", async () => {
    const long = `https://app.example/${"a".repeat(2049 - 20 - 3)}.js`;
    const exact = `https://app.example/${"b".repeat(2048 - 20 - 3)}.js`;
    expect([long.length, exact.length]).toEqual([2049, 2048]);
    register({ [keyFor(long)]: ID_A, [keyFor(exact)]: ID_B });
    const meta = await imagesOf(errorIn(long, exact));
    expect(meta).toEqual({ images: [{ type: "sourcemap", code_file: exact, debug_id: ID_B }] });
  });
});

describe("beforeSend", () => {
  it("sees debug_meta, and an event whose hook deleted it is sent without", async () => {
    register({ [keyFor("/srv/app/main.js")]: ID_A });
    const seen: unknown[] = [];
    const watching = client({ beforeSend: (e) => (seen.push(e.debug_meta), e) });
    watching.captureException(errorIn("/srv/app/main.js"));
    await watching.flush();
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0]!).events[0].event.debug_meta).toEqual(seen[0]);
    bodies = [];
    expect(seen).toEqual([{ images: [{ type: "sourcemap", code_file: "/srv/app/main.js", debug_id: ID_A }] }]);

    const stripping = client({ beforeSend: (e) => { const out = { ...e }; delete out.debug_meta; return out; } });
    stripping.captureException(errorIn("/srv/app/main.js"));
    const [event] = await sent(stripping);
    expect("debug_meta" in event!.event!).toBe(false);
    expect(bodies).toHaveLength(1);
  });
});

describe("grouping and scrubbing", () => {
  function wireOf(error: Error): { group: Record<string, unknown>; event: { fingerprint: string[] } } {
    let wire: unknown;
    const c = new OverseerClient({ clientKey: "k", includeSourceContext: false, beforeSend: (e: OverseerEvent) => ((wire = toWireEvent(e)), null) });
    c.init();
    c.captureException(error);
    c.close();
    return wire as { group: Record<string, unknown>; event: { fingerprint: string[] } };
  }

  it("fingerprint, legacyFingerprint and culprit are the same with and without the registry", () => {
    const files = ["/srv/app/dist/main.js", "/srv/app/dist/vendor.js"];
    const make = (): Error => errorIn(...files);
    const without = wireOf(make());
    register(Object.fromEntries(files.map((f, i) => [keyFor(f), i ? ID_B : ID_A])));
    const withIds = wireOf(make());
    expect((withIds.event as { debug_meta?: unknown }).debug_meta).toBeDefined();
    expect(withIds.group.fingerprint).toEqual(without.group.fingerprint);
    expect(withIds.group.legacyFingerprint).toEqual(without.group.legacyFingerprint);
    expect(withIds.group.culprit).toEqual(without.group.culprit);
    expect(withIds.group.culprit).toBeTruthy();
    expect(withIds.event.fingerprint).toEqual(without.event.fingerprint);
  });

  it("scrubEvent leaves the debug id and the code_file as they are", () => {
    const debug_meta = { images: [{ type: "sourcemap" as const, code_file: "https://app.example/assets/main-3f2a.js", debug_id: ID_A }] };
    const event: OverseerEvent = { id: "e1", type: "error", timestamp: "2026-12-01T00:00:00.000Z", level: "error", message: "boom", debug_meta };
    expect(scrubEvent(event).debug_meta).toEqual(debug_meta);
  });
});

describe("message events", () => {
  it("a message has no frames, so no debug_meta, even with a registry", async () => {
    register({ [keyFor("/srv/app/main.js")]: ID_A });
    const c = client();
    c.captureMessage("hello");
    const [entry] = await sent(c);
    expect("debug_meta" in entry!).toBe(false);
    expect(debugMetaFor({ id: "m", type: "message", timestamp: "t", level: "info", message: "hello" })).toBeUndefined();
  });
});

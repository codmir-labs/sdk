// @vitest-environment jsdom
/** A client with `enabled: false` captures nothing, so `init` starts no patch runtime and adds no page listener. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { close, init } from "../index";

const DSN = "https://ingest.example.test/api/overseer";

let fetchStub: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchStub = vi.fn(async () => new Response(JSON.stringify({ version: 1, patches: [] }), { status: 200 }));
  vi.stubGlobal("fetch", fetchStub);
});

afterEach(async () => {
  await close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("init with enabled: false", () => {
  it("makes no request, not even for the patch manifest", async () => {
    init({ dsn: DSN, clientKey: "k", enabled: false, selfHealing: { enabled: true } });
    await settle();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("adds no pagehide or visibilitychange listener, and close() resolves", async () => {
    const onWindow = vi.spyOn(window, "addEventListener");
    const onDocument = vi.spyOn(document, "addEventListener");
    init({ dsn: DSN, clientKey: "k", enabled: false, selfHealing: { enabled: true } });
    expect(onWindow.mock.calls.filter(([type]) => type === "pagehide")).toHaveLength(0);
    expect(onDocument.mock.calls.filter(([type]) => type === "visibilitychange")).toHaveLength(0);
    await expect(close()).resolves.toBeTypeOf("boolean");
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

describe("init with enabled: true", () => {
  it("still fetches the patch manifest once and adds the page listeners", async () => {
    const onWindow = vi.spyOn(window, "addEventListener");
    const onDocument = vi.spyOn(document, "addEventListener");
    init({ dsn: DSN, clientKey: "k", enabled: true, selfHealing: { enabled: true } });
    await settle();
    const manifests = fetchStub.mock.calls.filter(([url]) => String(url).includes("/patches/manifest"));
    expect(manifests).toHaveLength(1);
    expect(onWindow.mock.calls.filter(([type]) => type === "pagehide")).toHaveLength(1);
    expect(onDocument.mock.calls.filter(([type]) => type === "visibilitychange")).toHaveLength(1);
  });
});

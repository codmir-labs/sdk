import { describe, expect, it } from "vitest";
import { useWindowStorage } from "./jsdom-storage";

// Node 25 and later: the global has `localStorage` and `sessionStorage` accessors that answer `undefined`.
function node26Global(): Record<string, unknown> {
  const g: Record<string, unknown> = {};
  for (const name of ["localStorage", "sessionStorage"]) {
    Object.defineProperty(g, name, { get: () => undefined, set: () => {}, configurable: true, enumerable: true });
  }
  return g;
}

describe("useWindowStorage", () => {
  it("makes the window's storage the global's where the global answers undefined", () => {
    const g = node26Global();
    const win = { localStorage: { id: "local" }, sessionStorage: { id: "session" } };
    useWindowStorage(g, win);
    expect(g.localStorage).toBe(win.localStorage);
    expect(g.sessionStorage).toBe(win.sessionStorage);
  });

  it("changes nothing on a global that already holds the window's storage", () => {
    const win = { localStorage: { id: "local" }, sessionStorage: { id: "session" } };
    const g: Record<string, unknown> = { ...win };
    const before = Object.getOwnPropertyDescriptors(g);
    const restore = useWindowStorage(g, win);
    expect(Object.getOwnPropertyDescriptors(g)).toEqual(before);
    restore();
    expect(Object.getOwnPropertyDescriptors(g)).toEqual(before);
  });

  it("puts the global's own property back when restored", () => {
    const g = node26Global();
    const restore = useWindowStorage(g, { localStorage: {}, sessionStorage: {} });
    restore();
    expect(g.localStorage).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(g, "localStorage")?.get).toBeTypeOf("function");
  });

  it("says so when the global's property cannot be redefined", () => {
    const g: Record<string, unknown> = {};
    Object.defineProperty(g, "localStorage", { get: () => undefined, configurable: false });
    expect(() => useWindowStorage(g, { localStorage: {}, sessionStorage: {} })).toThrow(/cannot be redefined/);
  });
});

describe("useWindowStorage when the global's getter throws", () => {
  it("replaces it with the window's storage", () => {
    const g: Record<string, unknown> = {};
    for (const name of ["localStorage", "sessionStorage"]) {
      Object.defineProperty(g, name, {
        get: () => {
          throw new TypeError("invalid localStorage location");
        },
        configurable: true,
      });
    }
    const win = { localStorage: { id: "local" }, sessionStorage: { id: "session" } };
    useWindowStorage(g, win);
    expect(g.localStorage).toBe(win.localStorage);
  });
});

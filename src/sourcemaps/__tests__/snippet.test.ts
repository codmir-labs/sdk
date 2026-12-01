import { createContext, runInContext, Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { debugIdSnippet } from "../snippet";

const ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const FILE = "https://cdn.example.com/assets/app.js";
const registry = (ctx: object): Record<string, string> => JSON.parse(JSON.stringify(runInContext("globalThis.__codmirDebugIds", ctx) ?? null));

describe("the debug id snippet", () => {
  it("is one line", () => {
    expect(debugIdSnippet(ID)).not.toMatch(/[\r\n]/);
  });

  it("records {<stack>: <id>} when run as a script, and the stack names the file", () => {
    const ctx = createContext({});
    new Script(debugIdSnippet(ID), { filename: FILE }).runInContext(ctx);
    const entries = Object.entries(registry(ctx));
    expect(entries).toHaveLength(1);
    expect(entries[0][1]).toBe(ID);
    expect(entries[0][0]).toContain(FILE);
  });

  it("runs inside a strict function", () => {
    const ctx = createContext({});
    new Script(`(function () { "use strict"; ${debugIdSnippet(ID)} })();`, { filename: FILE }).runInContext(ctx);
    expect(Object.values(registry(ctx))).toEqual([ID]);
  });

  it("adds to a registry that is already there and defines nothing else", () => {
    const ctx = createContext({});
    runInContext('var before = Object.getOwnPropertyNames(globalThis); globalThis.__codmirDebugIds = { x: "y" };', ctx);
    new Script(debugIdSnippet(ID), { filename: FILE }).runInContext(ctx);
    expect(registry(ctx).x).toBe("y");
    expect(Object.keys(registry(ctx))).toHaveLength(2);
    expect(runInContext("Object.getOwnPropertyNames(globalThis).filter((n) => !before.includes(n) && n !== 'before')", ctx)).toEqual(["__codmirDebugIds"]);
  });

  it("never throws, even when Error throws", () => {
    const ctx = createContext({});
    runInContext('Error = function () { throw new TypeError("no errors here"); };', ctx);
    expect(() => new Script(debugIdSnippet(ID), { filename: FILE }).runInContext(ctx)).not.toThrow();
    expect(() => new Script(`(function () { "use strict"; ${debugIdSnippet(ID)} })();`).runInContext(ctx)).not.toThrow();
    expect(runInContext("globalThis.__codmirDebugIds", ctx)).toBeUndefined();
  });

  it("never throws when the registry cannot be written", () => {
    const ctx = createContext({});
    runInContext('Object.defineProperty(globalThis, "__codmirDebugIds", { get() { throw new Error("no"); }, configurable: true });', ctx);
    expect(() => new Script(debugIdSnippet(ID)).runInContext(ctx)).not.toThrow();
  });

  it("falls back to self when globalThis is missing", () => {
    const ctx = createContext({});
    runInContext("globalThis.self = globalThis; delete globalThis.globalThis;", ctx);
    new Script(debugIdSnippet(ID), { filename: FILE }).runInContext(ctx);
    expect(Object.values(JSON.parse(JSON.stringify(runInContext("self.__codmirDebugIds", ctx))))).toEqual([ID]);
  });
});

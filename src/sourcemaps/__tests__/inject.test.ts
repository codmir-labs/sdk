import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../cli-main";
import { injectDir } from "../inject";
import { debugIdSnippet } from "../snippet";
import { capture, CHUNK_CODE, commentId, fixture, put, read, sourceMap, tempDir, UUID } from "./helpers";

const CHUNKS = [
  { js: "assets/main.js", map: "assets/maps/main.js.map" },
  { js: "assets/lazy.js", map: "assets/lazy.js.map" },
];

describe("codmir-sourcemaps inject", () => {
  it("gives each chunk's snippet, comment and map the same id", () => {
    const dir = tempDir();
    fixture(dir);
    const results = injectDir(dir);
    const ids = new Set<string>();
    for (const { js, map } of CHUNKS) {
      const text = read(dir, js);
      const id = commentId(text);
      expect(id).toMatch(UUID);
      expect(text.split(`"${id}"`).length - 1).toBe(1); // one snippet carries it
      expect(text.split("//# debugId=").length - 1).toBe(1);
      expect(text).toContain(debugIdSnippet(id!));
      expect(JSON.parse(read(dir, map)).debugId).toBe(id);
      expect(results.find((r) => r.path === js)).toMatchObject({ status: "injected", id });
      ids.add(id!);
    }
    expect(ids.size).toBe(2);
  });

  it("keeps mappings byte-identical, every line number and the trailing URL comment last", () => {
    const dir = tempDir();
    fixture(dir);
    const before = { main: read(dir, "assets/main.js"), lazy: read(dir, "assets/lazy.js"), mainMap: read(dir, "assets/maps/main.js.map"), lazyMap: read(dir, "assets/lazy.js.map") };
    injectDir(dir);

    expect(JSON.parse(read(dir, "assets/maps/main.js.map")).mappings).toBe(JSON.parse(before.mainMap).mappings);
    expect(JSON.parse(read(dir, "assets/lazy.js.map")).mappings).toBe(JSON.parse(before.lazyMap).mappings);
    const rest = JSON.parse(read(dir, "assets/maps/main.js.map"));
    delete rest.debugId;
    expect(rest).toEqual(JSON.parse(before.mainMap));
    expect(read(dir, "assets/maps/main.js.map").startsWith('{\n  "version": 3')).toBe(true); // indentation kept

    const main = read(dir, "assets/main.js").split("\n");
    const codeLines = before.main.split("\n").slice(0, 3);
    expect(main.slice(0, 3)).toEqual(codeLines); // nothing above the code moved
    expect(main[3]).toBe(debugIdSnippet(commentId(read(dir, "assets/main.js"))!));
    expect(main[4]).toMatch(/^\/\/# debugId=/);
    expect(main[5]).toBe("//# sourceMappingURL=maps/main.js.map");
    expect(main[6]).toBe("");

    const lazy = read(dir, "assets/lazy.js");
    expect(lazy.startsWith(CHUNK_CODE.replace("chunk", "lazy").trimEnd() + "\n")).toBe(true);
    expect(lazy.split("\n").filter(Boolean).length).toBe(5); // the three lines of code, the snippet, the comment
  });

  it("leaves a script with no map and a script with a data: URL map untouched", () => {
    const dir = tempDir();
    fixture(dir);
    const plain = readFileSync(join(dir, "assets/plain.js"));
    const inline = readFileSync(join(dir, "assets/inline.js"));
    const results = injectDir(dir);
    expect(readFileSync(join(dir, "assets/plain.js")).equals(plain)).toBe(true);
    expect(readFileSync(join(dir, "assets/inline.js")).equals(inline)).toBe(true);
    expect(results.find((r) => r.path === "assets/plain.js")).toMatchObject({ status: "skipped", why: "no source map" });
    expect(results.find((r) => r.path === "assets/inline.js")).toMatchObject({ status: "skipped", why: "data: URL map" });
  });

  it("a second inject keeps every id and changes no byte", () => {
    const dir = tempDir();
    fixture(dir);
    injectDir(dir);
    const first = CHUNKS.map(({ js, map }) => [readFileSync(join(dir, js)), readFileSync(join(dir, map))]);
    const results = injectDir(dir);
    CHUNKS.forEach(({ js, map }, i) => {
      expect(readFileSync(join(dir, js)).equals(first[i][0])).toBe(true);
      expect(readFileSync(join(dir, map)).equals(first[i][1])).toBe(true);
      expect(results.find((r) => r.path === js)).toMatchObject({ status: "kept", id: commentId(read(dir, js)) });
    });
  });

  it("reports a map with a different debugId and changes nothing", () => {
    const dir = tempDir();
    const other = "11111111-2222-4333-8444-555555555555";
    const mine = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    put(dir, "a.js", `x();\n;void 0;\n//# debugId=${mine}\n//# sourceMappingURL=a.js.map\n`);
    put(dir, "a.js.map", sourceMap({ debugId: other }));
    const js = readFileSync(join(dir, "a.js"));
    const map = readFileSync(join(dir, "a.js.map"));
    const io = capture();
    return main(["inject", dir], { ...io, env: {} }).then((code) => {
      expect(code).toBe(1);
      expect(io.out()).toContain(`error a.js (the map has a different debugId (${other}))`);
      expect(readFileSync(join(dir, "a.js")).equals(js)).toBe(true);
      expect(readFileSync(join(dir, "a.js.map")).equals(map)).toBe(true);
    });
  });

  it("writes a kept id into a map that lacks it, once", () => {
    const dir = tempDir();
    const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    put(dir, "a.js", `x();\n//# debugId=${id}\n`);
    put(dir, "a.js.map", sourceMap());
    const js = readFileSync(join(dir, "a.js"));
    expect(injectDir(dir)[0]).toMatchObject({ status: "kept", id });
    expect(readFileSync(join(dir, "a.js")).equals(js)).toBe(true); // no second snippet, no second comment
    expect(JSON.parse(read(dir, "a.js.map")).debugId).toBe(id);
  });

  it("reuses the id a map already has when its script has none", () => {
    const dir = tempDir();
    const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    put(dir, "a.js", "x();\n");
    put(dir, "a.js.map", sourceMap({ debugId: id }));
    expect(injectDir(dir)[0]).toMatchObject({ status: "injected", id });
    expect(commentId(read(dir, "a.js"))).toBe(id);
  });

  it("never follows a map path out of the folder", () => {
    const dir = tempDir();
    const outside = tempDir();
    put(outside, "secret.map", sourceMap());
    mkdirSync(join(dir, "site"));
    put(dir, "site/a.js", "x();\n//# sourceMappingURL=../../" + outside.split("/").pop() + "/secret.map\n");
    put(dir, "site/b.js", "y();\n//# sourceMappingURL=link.map\n");
    symlinkSync(join(outside, "secret.map"), join(dir, "site/link.map"));
    const before = read(dir, "site/b.js");
    const results = injectDir(join(dir, "site"));
    expect(results.every((r) => r.status === "skipped")).toBe(true);
    expect(read(dir, "site/b.js")).toBe(before);
    expect(read(outside, "secret.map")).toBe(sourceMap());
  });

  it("prints one line per file and a summary; --dry-run writes nothing", async () => {
    const dir = tempDir();
    fixture(dir);
    const before = read(dir, "assets/main.js");
    const dry = capture();
    expect(await main(["inject", dir, "--dry-run"], { ...dry, env: {} })).toBe(0);
    expect(read(dir, "assets/main.js")).toBe(before);
    expect(dry.out()).toContain("would inject assets/main.js");
    expect(dry.out()).toContain("dry run: injected 2, kept 0, skipped 2, errors 0");

    const io = capture();
    expect(await main(["inject", dir], { ...io, env: {} })).toBe(0);
    const lines = io.out().trimEnd().split("\n");
    expect(lines).toHaveLength(5);
    expect(lines).toContainEqual(expect.stringMatching(/^injected assets\/lazy\.js [0-9a-f-]{36}$/));
    expect(lines).toContainEqual(expect.stringMatching(/^injected assets\/main\.js [0-9a-f-]{36}$/));
    expect(lines).toContain("skipped assets/inline.js (data: URL map)");
    expect(lines).toContain("skipped assets/plain.js (no source map)");
    expect(lines[4]).toBe("injected 2, kept 0, skipped 2, errors 0");
    const again = capture();
    await main(["inject", dir], { ...again, env: {} });
    expect(again.out()).toMatch(/^kept assets\/lazy\.js [0-9a-f-]{36}$/m);
    expect(again.out()).toContain("injected 0, kept 2, skipped 2, errors 0");
  });
});

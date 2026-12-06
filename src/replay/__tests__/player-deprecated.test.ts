/**
 * `ReplayPlayer` plays nothing, so every export that exists only for it carries a `@deprecated` tag, in the source
 * and in the declaration files. The declaration part needs `npm run build` first; CI runs it after the build.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const marked = [
  /export class ReplayPlayer\b/,
  /export function createReplayPlayer\b/,
  /export interface PlayerConfig\b/,
  /export type PlaybackState\b/,
  /export type PlaybackSpeed\b/,
];

/** True when the text just above the declaration's match is a JSDoc block that holds `@deprecated`. */
function deprecatedAbove(text: string, declaration: RegExp): boolean {
  const at = text.search(declaration);
  if (at < 0) return false;
  const above = text.slice(0, at).replace(/\b(?:declare|export)\s+$/, "").trimEnd();
  if (!above.endsWith("*/")) return false;
  const block = above.slice(above.lastIndexOf("/**"));
  return block.startsWith("/**") && block.includes("@deprecated");
}

describe("the replay player is marked deprecated (source)", () => {
  const source = readFileSync(join(root, "src/replay/index.ts"), "utf8");
  it.each(marked.map((d) => [d.source, d] as const))("%s has a JSDoc block with @deprecated directly above it", (_name, d) => {
    expect(deprecatedAbove(source, d)).toBe(true);
  });

  it("says that it plays nothing, where replays are watched and when it goes", () => {
    const at = source.search(/export class ReplayPlayer\b/);
    const block = source.slice(source.slice(0, at).lastIndexOf("/**"), at);
    expect(block).toMatch(/plays nothing/);
    expect(block).toMatch(/Codmir app/);
    expect(block).toMatch(/next major version/);
  });
});

const declarations = ["dist/replay/index.d.ts", "dist/replay/index.d.cts"].map((f) => join(root, f));
const hasDist = declarations.every((f) => existsSync(f));

describe.skipIf(!hasDist)("the replay player is marked deprecated (built declarations)", () => {
  it.each([/class ReplayPlayer\b/, /function createReplayPlayer\b/])("%s carries @deprecated in every declaration file", (d) => {
    for (const file of declarations) {
      expect(deprecatedAbove(readFileSync(file, "utf8"), d), file).toBe(true);
    }
  });
});

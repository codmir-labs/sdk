import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");

const WORDS: Record<string, number> = {
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, "twenty-one": 21, "twenty-two": 22, "twenty-three": 23, "twenty-four": 24, "twenty-five": 25,
};

describe("the README's entry point count", () => {
  it("is the number of exports of package.json, ./package.json aside", () => {
    const exportsOf = JSON.parse(read("package.json")).exports as Record<string, unknown>;
    const entryPoints = Object.keys(exportsOf).filter((key) => key !== "./package.json").length;

    // "One package, 20 entry points": digits or a number word.
    const said = /One package, ([\w-]+) entry points/.exec(read("README.md"))?.[1];
    expect(said, "the README's opening sentence names its entry points").toBeDefined();
    const count = /^\d+$/.test(said as string) ? Number(said) : WORDS[(said as string).toLowerCase()];
    expect(count).toBe(entryPoints);
  });
});

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url).pathname;

// The pattern is built from parts, so this file does not match itself.
const OLD_PATH = new RegExp(["Settings\\s*(>|→|->|›)\\s*", "Codmir SDK"].join(""));

const SKIPPED_DIRS = new Set(["node_modules", "dist"]);
const BINARY = /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|eot|pdf|zip|gz|mp4|webm)$/i;
const ROOT_DOCS = ["README.md", "CONTRIBUTING.md", "MIGRATION_GUIDE.md", "AI_REFERENCE.md"];

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    if (SKIPPED_DIRS.has(name)) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path);
    return BINARY.test(name) ? [] : [path];
  });

describe("the settings path in comments and docs", () => {
  it("names the full path through Integrations, never the old short one", () => {
    const files = [
      ...walk(join(root, "src")),
      ...walk(join(root, "examples")),
      ...ROOT_DOCS.map((name) => join(root, name)).filter(existsSync),
      ...(existsSync(join(root, "docs")) ? walk(join(root, "docs")) : []),
    ];
    const hits: string[] = [];
    for (const file of files) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, index) => {
          if (OLD_PATH.test(line)) hits.push(`${relative(root, file)}:${index + 1}`);
        });
    }
    expect(
      hits,
      `old settings path, write "Settings > Integrations > Codmir SDK" at: ${hits.join(", ")}`,
    ).toEqual([]);
  });
});

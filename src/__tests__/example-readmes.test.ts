/**
 * Every `examples/*\/README.md` that installs something in a code block builds the SDK at the repo root first: `dist` is
 * not committed and each example depends on the built package, so an install before a build fails from a fresh clone
 * with `ERR_MODULE_NOT_FOUND`. A README with no install step has nothing to order and passes. A line that installs and
 * builds together (`npm ci && npm run build`) is the root's own install, not the example's.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const examples = fileURLToPath(new URL("../../examples/", import.meta.url));
const names = readdirSync(examples, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

/** The commands of every fenced block, one per line, with trailing `# comments` removed. */
function commandsOf(readme: string): string[] {
  const out: string[] = [];
  for (const block of readme.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)) {
    for (const line of block[1].split("\n")) out.push(line.replace(/\s+#.*$/, "").trim());
  }
  return out;
}

const isBuild = (line: string) => /\bnpm run build\b/.test(line);
const isInstall = (line: string) => /\bnpm (install|ci|i)\b/.test(line) && !isBuild(line);

describe("example READMEs build the SDK before they install", () => {
  it("finds the six examples", () => {
    expect(names).toEqual(["feedback", "fullstack-basic", "log-findings", "log-read", "nextjs-build", "node-smoke"]);
  });

  it.each(names)("examples/%s/README.md", (name) => {
    const lines = commandsOf(readFileSync(`${examples}${name}/README.md`, "utf8"));
    const install = lines.findIndex(isInstall);
    if (install === -1) return;
    const build = lines.findIndex(isBuild);
    expect(build, "a root `npm run build` before the first install").toBeGreaterThanOrEqual(0);
    expect(build).toBeLessThan(install);
  });
});

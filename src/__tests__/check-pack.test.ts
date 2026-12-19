import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/check-pack.mjs run on small packages made here. npm lists what it would pack, and the script names each file that
// package.json points at which the list lacks, and each types target that is not a declaration file.
const SCRIPT = fileURLToPath(new URL("../../scripts/check-pack.mjs", import.meta.url));

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Files = Record<string, string>;

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "check-pack-"));
  made.push(dir);
  return dir;
};

function write(dir: string, files: Files): string {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

const pair = (name: string) => ({
  import: { types: `./dist/${name}.d.ts`, default: `./dist/${name}.js` },
  require: { types: `./dist/${name}.d.cts`, default: `./dist/${name}.cjs` },
});

const manifest = (extra: Record<string, unknown> = {}) => ({
  name: "fixture",
  version: "1.0.0",
  type: "module",
  main: "./dist/index.js",
  module: "./dist/index.js",
  types: "./dist/index.d.ts",
  bin: { fixture: "./dist/cli.js" },
  files: ["dist"],
  exports: { ".": pair("index"), "./b": pair("b"), "./package.json": "./package.json" },
  ...extra,
});

// The files a build leaves in dist, less the named ones.
const built = (without: string[] = []): Files =>
  Object.fromEntries(
    ["index.js", "index.cjs", "index.d.ts", "index.d.cts", "b.js", "b.cjs", "b.d.ts", "b.d.cts", "cli.js"]
      .filter((name) => !without.includes(name))
      .map((name) => [`dist/${name}`, "export {};\n"]),
  );

const pkg = (extra: Record<string, unknown>, files: Files): string =>
  write(scratch(), { "package.json": JSON.stringify(manifest(extra), null, 2), ...files });

const run = (args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) => {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env, encoding: "utf8" });
  return { code: result.status, out: result.stdout, err: result.stderr };
};

// The environment of a run in which `npm` is a script that answers every call with the given JSON: each shape of npm's answer is read
// the same on any npm that runs the suite.
function withNpmAnswering(answer: unknown): NodeJS.ProcessEnv {
  const dir = scratch();
  writeFileSync(join(dir, "npm"), `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(answer)}\nJSON\n`, { mode: 0o755 });
  return { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` };
}

// The package file npm pack makes from a directory.
function tarballOf(dir: string): string {
  const out = scratch();
  const name = execFileSync("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", out], { cwd: dir, encoding: "utf8" });
  return join(out, name.trim().split("\n").pop() ?? "");
}

describe("scripts/check-pack.mjs", () => {
  it("passes a package that holds every file package.json names, and counts them", () => {
    const r = run([], pkg({}, built()));
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("pack ok: 10 targets in 10 files");
  }, 30_000);

  it("names a types file that was never built, and only that file", () => {
    const r = run([], pkg({}, built(["b.d.ts"])));
    expect(r.code).toBe(1);
    expect(r.err).toContain("./dist/b.d.ts (exports ./b import types): not in the package");
    expect(r.err).toContain("package.json names 1 file(s)");
  }, 30_000);

  it("names every missing file, not only the first", () => {
    const r = run([], pkg({}, built(["b.d.ts", "b.d.cts"])));
    expect(r.code).toBe(1);
    expect(r.err).toContain("./dist/b.d.ts (exports ./b import types): not in the package");
    expect(r.err).toContain("./dist/b.d.cts (exports ./b require types): not in the package");
    expect(r.err).toContain("package.json names 2 file(s)");
  }, 30_000);

  it("names a types file that is on disk but outside files, as ./src/runtime/index.ts was in 2.0.1", () => {
    const exports = { ".": pair("index"), "./runtime": { types: "./src/runtime/index.ts", default: "./dist/b.js" } };
    const r = run([], pkg({ exports }, { ...built(), "src/runtime/index.ts": "export {};\n" }));
    expect(r.code).toBe(1);
    expect(r.err).toContain("./src/runtime/index.ts (exports ./runtime types): not in the package");
    expect(r.err).toContain("./src/runtime/index.ts (exports ./runtime types): a types target must be a declaration file");
  }, 30_000);

  it("names a declaration file that a files entry drops", () => {
    const r = run([], pkg({ files: ["dist", "!dist/b.d.ts"] }, built()));
    expect(r.code).toBe(1);
    expect(r.err).toContain("./dist/b.d.ts (exports ./b import types): not in the package");
    expect(r.err).toContain("package.json names 1 file(s)");
  }, 30_000);

  it("refuses a types target that is a source file, even when the package holds it", () => {
    const exports = { ".": pair("index"), "./x": { types: "./src/x.ts", default: "./dist/b.js" } };
    const r = run([], pkg({ files: ["dist", "src"], exports }, { ...built(), "src/x.ts": "export {};\n" }));
    expect(r.code).toBe(1);
    expect(r.err).toContain("./src/x.ts (exports ./x types): a types target must be a declaration file");
    expect(r.err).not.toContain("not in the package");
  }, 30_000);

  it("refuses a pattern target instead of skipping it", () => {
    const exports = { ".": pair("index"), "./y/*": { types: "./dist/y/*.d.ts", default: "./dist/y/*.js" } };
    const r = run([], pkg({ exports }, built()));
    expect(r.code).toBe(1);
    expect(r.err).toContain("./dist/y/*.js (exports ./y/* default): a pattern is not checked here, so name the file");
  }, 30_000);

  it("checks a package file that already exists, from any directory", () => {
    const good = run(["--tarball", tarballOf(pkg({}, built()))], scratch());
    expect(good.code).toBe(0);
    expect(good.out.trim()).toBe("pack ok: 10 targets in 10 files");
    const bad = run(["--tarball", tarballOf(pkg({}, built(["b.d.ts"])))], scratch());
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("./dist/b.d.ts (exports ./b import types): not in the package");
  }, 60_000);

  it.skipIf(process.platform === "win32")("reads npm's listing whether it is an array, as up to npm 11, or an object keyed by package name, as in npm 12", () => {
    const dir = pkg({}, built());
    const entry = { id: "fixture@1.0.0", name: "fixture", files: ["package.json", ...Object.keys(built())].map((path) => ({ path, size: 1, mode: 420 })) };
    for (const [shape, answer] of [["an array", [entry]], ["an object", { fixture: entry }]] as const) {
      const r = run([], dir, withNpmAnswering(answer));
      expect(r.code, shape).toBe(0);
      expect(r.out.trim(), shape).toBe("pack ok: 10 targets in 10 files");
    }
  }, 30_000);

  it.skipIf(process.platform === "win32")("exits 2 when npm lists no package", () => {
    for (const answer of [[], {}]) {
      const r = run([], pkg({}, built()), withNpmAnswering(answer));
      expect(r.code).toBe(2);
      expect(r.err).toContain("check-pack: could not read the package: npm pack --dry-run --json listed no package");
    }
  }, 30_000);

  it("exits 2, not 1, when it is called wrongly or the package cannot be read", () => {
    const dir = scratch();
    for (const args of [["--tarball"], ["--bogus"], ["--tarball", "a.tgz", "b.tgz"]]) {
      const r = run(args, dir);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.err).toContain("usage: node scripts/check-pack.mjs [--tarball <file>]");
    }
    const unreadable = run(["--tarball", join(dir, "missing.tgz")], dir);
    expect(unreadable.code).toBe(2);
    expect(unreadable.err).toContain("check-pack: could not read the package:");
  }, 30_000);
});

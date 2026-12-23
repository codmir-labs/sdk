import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Who may release, and in which order: .github/workflows/release.yml and ci.yml.
// The files are read line by line, as the 2-space block-style YAML they are written in.
const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

function workflow(name) {
  const lines = readFileSync(new URL(`../workflows/${name}`, import.meta.url), "utf8").split("\n");
  const file = { indent: -2, line: -1, end: lines.length };

  // The keys one level inside a block, each with the line range of its own block.
  function keys(block) {
    const indent = block.indent + 2;
    const found = [];
    for (let line = block.line + 1; line < block.end; line++) {
      const match = /^( *)([\w-]+):/.exec(lines[line]);
      if (match && match[1].length === indent) found.push({ name: match[2], indent, line });
    }
    return found.map((key, i) => ({ ...key, end: i + 1 < found.length ? found[i + 1].line : block.end }));
  }

  function key(block, wanted) {
    const found = keys(block).find((candidate) => candidate.name === wanted);
    if (!found) throw new Error(`${name} has no ${wanted} there`);
    return found;
  }

  const names = (block) => keys(block).map((found) => found.name);
  const value = (block, wanted) => lines[key(block, wanted).line].replace(/^[^:]*:\s*/, "");
  // The lines of a block without comments and empty lines.
  const code = (block) => lines.slice(Math.max(block.line, 0), block.end).map((line) => line.replace(/(^|\s)#.*/, "").trim()).filter(Boolean);
  return { lines, on: key(file, "on"), jobs: key(file, "jobs"), file, key, names, value, code };
}

const ci = workflow("ci.yml");
const release = workflow("release.yml");
const job = (name) => release.key(release.jobs, name);
const at = (steps, wanted) => steps.findIndex((step) => step.includes(wanted));

describe("ci.yml", () => {
  it("tests every push and pull request, and lends its tests to release.yml", () => {
    expect(ci.names(ci.on)).toEqual(["push", "pull_request", "workflow_dispatch", "workflow_call"]);
    expect(ci.names(ci.jobs)).toEqual(["build"]);
    expect(ci.names(ci.key(ci.jobs, "build"))).not.toContain("if");
  });

  // check:dist asks whether each file package.json names is on disk; check:pack asks whether it is in the package npm would publish.
  it("runs check:pack right after check:dist", () => {
    const steps = ci.code(ci.key(ci.jobs, "build"));
    const dist = steps.indexOf("- run: npm run check:dist");
    expect(dist).toBeGreaterThan(-1);
    expect(steps[dist + 1]).toBe("- run: npm run check:pack");
  });
});

describe("release.yml", () => {
  it("starts only when it is told to, and writes nothing unless it is told to publish", () => {
    expect(release.names(release.on)).toEqual(["workflow_dispatch"]);
    const inputs = release.key(release.key(release.on, "workflow_dispatch"), "inputs");
    expect(release.value(release.key(inputs, "publish"), "default")).toBe("false");
    expect(release.value(release.key(release.file, "env"), "DRY_RUN")).toBe("${{ !inputs.publish && '--dry-run' || '' }}");
  });

  it("publishes from main only, and one release at a time", () => {
    expect(release.value(job("ready"), "if")).toBe("github.ref == 'refs/heads/main' || !inputs.publish");
    expect(release.value(release.key(release.file, "concurrency"), "group")).toBe("release");
  });

  it("asks npm first, then runs the tests, and only then the release", () => {
    expect(release.names(release.jobs)).toEqual(["ready", "test", "release"]);
    expect(at(release.code(job("ready")), "publish.mjs trust $DRY_RUN")).toBeGreaterThan(-1);
    expect(release.value(job("test"), "needs")).toBe("[ready]");
    expect(release.value(job("test"), "uses")).toBe("./.github/workflows/ci.yml");
    expect(release.value(job("release"), "needs")).toBe("[ready, test]");
    // An `if` could let the release run after a job it needs has failed.
    expect(release.names(job("test"))).not.toContain("if");
    expect(release.names(job("release"))).not.toContain("if");
  });

  it("builds and checks the package, finishes the last release, makes the version, and publishes it", () => {
    const steps = release.code(job("release"));
    const order = [
      'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"',
      "npm ci",
      "npm run build",
      "npm run check:dist",
      "npm run check:pack",
      "publish.mjs $DRY_RUN",
      "npx semantic-release ${DRY_RUN:+--dry-run ",
    ].map((step) => at(steps, step));
    expect(order).not.toContain(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(steps.at(-1)).toBe("run: node .github/release/publish.mjs $DRY_RUN");
  });

  // npm accepts the workflow by the identity GitHub gives it; a stored key would win over that and would have to be renewed.
  it("shows npm the workflow's identity and holds no npm key", () => {
    for (const name of ["ready", "release"]) expect(release.value(release.key(job(name), "permissions"), "id-token")).toBe("write");
    expect(release.code(release.file).join("\n")).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|registry-url|secrets\./);
  });

  // A tag can be moved to other code, and a cache can be filled by another run. Both would run with the right to publish.
  it("names every action by its commit and reads no cache", () => {
    for (const [name, file] of Object.entries({ ci, release })) {
      const used = file.lines.filter((line) => /\buses:/.test(line) && !/uses: \.\//.test(line));
      expect(used.length, name).toBeGreaterThan(1);
      for (const line of used) expect(line, name).toMatch(/uses: [\w-]+\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
    const steps = release.code(release.file);
    expect(steps.filter((step) => step.includes("actions/setup-node@"))).toHaveLength(2);
    expect(steps.filter((step) => step === "package-manager-cache: false")).toHaveLength(2);
    expect(steps.join("\n")).not.toMatch(/^cache:|actions\/cache/m);
  });
});

describe("nothing else releases", () => {
  it("no npm script and no other job runs semantic-release or publishes", () => {
    const RELEASES = /semantic-release|publish\.mjs|\b(?:npm|pnpm|yarn)\s+publish\b/;
    expect(Object.entries(scripts).filter(([, command]) => RELEASES.test(command))).toEqual([]);
    expect(ci.code(ci.file).filter((line) => RELEASES.test(line))).toEqual([]);
  });

  it("prepublishOnly builds, then runs both package checks", () => {
    expect(scripts.prepublishOnly).toBe("npm run build && npm run check:dist && npm run check:pack");
  });
});

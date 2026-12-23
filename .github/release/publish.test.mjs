import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { notesOf } from "./publish.mjs";

// publish.mjs run as release.yml runs it, on a tiny package: real git, real `npm publish` and `npm install`, against a
// stand-in for the npm registry, and a stand-in for `gh`. Nothing leaves the machine.
const SCRIPT = fileURLToPath(new URL("./publish.mjs", import.meta.url));
const NAME = "publish-fixture";

let root, repo, bin, registry;

// What npm and GitHub's identity service answer, as far as the script asks. `refuse` is the number of publishes npm
// turns down; `loseAnswer` makes npm take a package and answer with an error; `trusted` is npm's word on the workflow.
async function startRegistry() {
  const state = { packages: {}, published: [], refuse: 0, loseAnswer: false, down: false, trusted: true, asked: [] };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const send = (status, body) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
      };
      const { pathname, searchParams } = new URL(request.url, state.url);
      state.asked.push(`${request.method} ${pathname}`);
      if (state.down) return send(503, { error: "away" });
      if (pathname === "/identity") return send(200, { value: `identity for ${searchParams.get("audience")}` });
      if (pathname.startsWith("/-/npm/v1/oidc/token/exchange/package/")) {
        const known = request.headers.authorization === "Bearer identity for npm:registry.npmjs.org";
        return state.trusted && known ? send(201, { token: "short-lived" }) : send(404, { message: "no such publisher" });
      }
      const packument = state.packages[NAME];
      if (request.method === "PUT") {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const [version] = Object.keys(body.versions);
        if (state.refuse > 0) {
          state.refuse -= 1;
          return send(403, { error: "not today" });
        }
        state.published.push(version);
        const [file] = Object.values(body._attachments);
        state.packages[NAME] = {
          name: NAME,
          versions: { ...packument?.versions, ...body.versions },
          "dist-tags": { ...packument?.["dist-tags"], ...body["dist-tags"] },
          files: { ...packument?.files, [version]: Buffer.from(file.data, "base64") },
        };
        return state.loseAnswer ? send(500, { error: "lost" }) : send(201, { ok: true });
      }
      if (!packument) return send(404, { error: "not found" });
      if (pathname === `/-/package/${NAME}/dist-tags`) return send(200, packument["dist-tags"]);
      const file = new RegExp(`^/${NAME}/-/${NAME}-(.+)\\.tgz$`).exec(pathname);
      if (file) return packument.files[file[1]] ? send(200, packument.files[file[1]]) : send(404, {});
      if (pathname === `/${NAME}`) return send(200, { name: NAME, versions: packument.versions, "dist-tags": packument["dist-tags"] });
      const version = packument.versions[pathname.slice(NAME.length + 2)];
      return version ? send(200, version) : send(404, { error: "version not found" });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.close = () => new Promise((resolve) => server.close(resolve));
  return state;
}

const git = (...args) => {
  const { status, stdout, stderr } = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  if (status !== 0) throw new Error(stderr);
  return stdout.trim();
};

// What semantic-release leaves behind: the version in package.json, its notes on top of CHANGELOG.md, a commit and a tag.
function release(version, notes) {
  const file = join(repo, "CHANGELOG.md");
  const pkg = {
    name: NAME,
    version,
    license: "MIT",
    exports: { import: "./index.mjs", require: "./index.cjs" },
    files: ["index.mjs", "index.cjs"],
  };
  writeFileSync(join(repo, "package.json"), JSON.stringify(pkg));
  writeFileSync(join(repo, "package-lock.json"), JSON.stringify({ name: NAME, version, lockfileVersion: 3, requires: true, packages: { "": { name: NAME, version } } }));
  writeFileSync(join(repo, "index.mjs"), `export const version = "${version}";\n`);
  writeFileSync(join(repo, "index.cjs"), `exports.version = "${version}";\n`);
  writeFileSync(file, `# [${version}](https://example.com) (2026-12-23)\n\n${notes}\n\n${existsSync(file) ? readFileSync(file, "utf8") : ""}`);
  git("add", ".");
  git("commit", "--quiet", "--message", `chore(release): ${version}`);
  git("tag", `v${version}`);
}

function stub(name, script) {
  const file = join(bin, name);
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
}

async function run(args = [], env = {}) {
  const child = spawn(process.execPath, [SCRIPT, ...args], {
    cwd: repo,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: root,
      npm_config_cache: join(root, "npm-cache"),
      npm_config_update_notifier: "false",
      npm_config_fetch_retries: "0", // npm waits 10 s before it repeats a request that failed
      NPM_CONFIG_USERCONFIG: join(root, "npmrc"),
      RELEASE_REGISTRY: registry.url,
      RELEASE_WAIT_MS: "300",
      RELEASE_PAUSE_MS: "50",
      ...env,
    },
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  return { code, output };
}

const releasesOnGitHub = () => (existsSync(join(root, "gh")) ? readFileSync(join(root, "gh"), "utf8") : "");

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "publish-test-"));
  repo = join(root, "repo");
  bin = join(root, "bin");
  mkdirSync(repo);
  mkdirSync(bin);
  git("init", "--quiet", "--initial-branch", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  registry = await startRegistry();
  writeFileSync(join(root, "npmrc"), `//${new URL(registry.url).host}/:_authToken=stand-in\n`);
  // `gh release view` finds what `gh release create` wrote; the notes come on stdin.
  stub(
    "gh",
    `case "$2" in
view) grep -q "^release $3\\$" "${root}/gh" 2>/dev/null && echo "https://example.com/$3" || { echo "release not found" >&2; exit 1; } ;;
create) { echo "release $3"; cat; echo; } >> "${root}/gh" ;;
esac`,
  );
  release("1.0.0", "### Features\n\n* the first one");
});

afterEach(async () => {
  await registry.close();
  rmSync(root, { recursive: true, force: true });
});

describe("publish.mjs", { timeout: 60_000 }, () => {
  it("publishes the newest tag, installs it, and releases it on GitHub with its own notes", async () => {
    release("1.1.0", "### Features\n\n* the second one");
    writeFileSync(join(repo, "index.cjs"), "throw new Error('not what the tag holds')");
    const { code, output } = await run();
    expect(output).toContain(`Published ${NAME}@1.1.0 to npm`);
    expect(output).toContain(`${NAME}@1.1.0 installs from npm in an empty folder`);
    expect(code).toBe(0);
    expect(registry.published).toEqual(["1.1.0"]);
    // npm stores the commit a version was made from, and the README tells people to look there.
    expect(registry.packages[NAME].versions["1.1.0"].gitHead).toBe(git("rev-parse", "v1.1.0"));
    expect(releasesOnGitHub()).toBe("release v1.1.0\n### Features\n\n* the second one\n");
  });

  it("changes nothing when it is started again", async () => {
    await run();
    const { code, output } = await run();
    expect(code).toBe(0);
    expect(output).toContain(`${NAME}@1.0.0 is on npm`);
    expect(output).toContain("GitHub has the release");
    expect(registry.published).toEqual(["1.0.0"]);
    expect(releasesOnGitHub().match(/^release /gm)).toHaveLength(1);
  });

  it("writes nothing in a rehearsal", async () => {
    const { code, output } = await run(["--dry-run"]);
    expect(code).toBe(0);
    expect(output).toContain(`${NAME}@1.0.0 is not on npm; it would be published`);
    expect(registry.published).toEqual([]);
    expect(releasesOnGitHub()).toBe("");
  });

  it("fails when npm refuses, says how to allow the workflow, and finishes the same version the next time", async () => {
    registry.refuse = 1;
    const first = await run();
    expect(first.code).toBe(1);
    expect(first.output).toMatch(/::error::npm did not take publish-fixture@1\.0\.0\..*npm@\^11\.15\.0 trust github publish-fixture/);
    expect(releasesOnGitHub()).toBe("");
    const second = await run();
    expect(second.code).toBe(0);
    expect(registry.published).toEqual(["1.0.0"]);
    expect(releasesOnGitHub()).toContain("release v1.0.0");
  });

  it("goes on when npm took the package and only its answer was lost", async () => {
    registry.loseAnswer = true;
    const { code } = await run();
    expect(code).toBe(0);
    expect(registry.packages[NAME]["dist-tags"].latest).toBe("1.0.0");
  });

  it("does not call a version released that nobody can install", async () => {
    await run();
    registry.packages[NAME].files["1.0.0"] = Buffer.from("something else");
    rmSync(join(root, "gh"));
    const { code, output } = await run();
    expect(code).toBe(1);
    expect(output).toContain("cannot be installed from npm: its file is not the one npm signed for");
    expect(releasesOnGitHub()).toBe("");
  });

  it("does not take a registry that is away for a version that is not published", async () => {
    registry.down = true;
    const { code, output } = await run();
    expect(code).toBe(1);
    expect(output).toContain("answered 503, so nothing more is done");
    expect(registry.asked.filter((line) => line.startsWith("PUT"))).toEqual([]);
  });
});

describe("publish.mjs trust", () => {
  const identity = () => ({ ACTIONS_ID_TOKEN_REQUEST_URL: `${registry.url}/identity?v=1`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x" });

  it("passes when npm accepts the workflow, and never shows the key npm answers with", async () => {
    stub("npm", "echo 11.6.2");
    const { code, output } = await run(["trust"], identity());
    expect(code).toBe(0);
    expect(output).toBe(`npm accepts this workflow for ${NAME}\n`);
  });

  it("fails when npm does not know the workflow; a rehearsal only says so", async () => {
    stub("npm", "echo 11.6.2");
    registry.trusted = false;
    const real = await run(["trust"], identity());
    expect(real.code).toBe(1);
    expect(real.output).toContain("::error::npm does not accept this workflow");
    const rehearsal = await run(["trust", "--dry-run"], identity());
    expect(rehearsal.code).toBe(0);
    expect(rehearsal.output).toContain("Not ready to publish: npm does not accept this workflow");
  });

  it.each([
    ["an npm that cannot publish without a key", "echo 11.4.9", {}, "npm 11.4.9 cannot publish without a key"],
    ["a job without the permission", "echo 12.0.0", { ACTIONS_ID_TOKEN_REQUEST_URL: "" }, "id-token: write"],
  ])("fails on %s", async (_, npm, env, message) => {
    stub("npm", npm);
    const { code, output } = await run(["trust"], { ...identity(), ...env });
    expect(code).toBe(1);
    expect(output).toContain(message);
  });
});

describe("notesOf", () => {
  const changelog = [
    "# [2.1.0](https://example.com) (2026-12-23)",
    "",
    "### Features",
    "",
    "```sh",
    "# a comment, not a heading",
    "```",
    "",
    "## [2.0.1](https://example.com) (2026-12-01)",
    "",
    "* a fix",
    "",
    "# 2.0.1-beta.1",
    "",
    "* a trial",
  ].join("\n");

  it.each([
    ["2.1.0", "### Features\n\n```sh\n# a comment, not a heading\n```"],
    ["2.0.1", "* a fix"],
    ["2.0.1-beta.1", "* a trial"],
    ["2.0", ""],
  ])("finds the section of %s", (version, notes) => {
    expect(notesOf(changelog, version)).toBe(notes);
  });
});

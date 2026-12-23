#!/usr/bin/env node
// Brings the newest version tag to the people who use the package: npm, an install that works, a GitHub release.
//
//   node .github/release/publish.mjs trust     ask npm whether it accepts this workflow, before anything is written
//   node .github/release/publish.mjs           publish the newest `v*` tag, install it in an empty folder, release it on GitHub
//   ... --dry-run                              say what would be done and write nothing
//
// release.yml runs it before and after semantic-release, which only makes a version: the notes, the commit and the tag.
// Every step asks first whether its work is done, so a release that stopped half way (npm refused, a site was away) is
// finished by starting the workflow again. Plain Node, no dependency.
//
// npm accepts the workflow itself, not a stored key: the package's settings on npm name this repository and the file
// release.yml ("trusted publishing", https://docs.npmjs.com/trusted-publishers).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const REGISTRY = (process.env.RELEASE_REGISTRY ?? "https://registry.npmjs.org").replace(/\/+$/, "");
const WAIT_MS = Number(process.env.RELEASE_WAIT_MS ?? 10 * 60_000); // for a published version to become installable
const PAUSE_MS = Number(process.env.RELEASE_PAUSE_MS ?? 10_000);
const OLDEST_NPM = [11, 5, 1]; // the first npm that can publish without a key

const howToAllow = (name) => `An owner of ${name} allows it once, signed in to npm (\`npm login\`):

  npx -y npm@^11.15.0 trust github ${name} --file release.yml --repo codmir-labs/sdk --allow-publish

npm drops the permission when nothing is published within two days, so do it shortly before a release.
Then start this workflow again: it goes on where it stopped.`;

class ReleaseError extends Error {}

function say(line) {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`);
}

// Runs a command and shows its output; false when it failed.
const ran = (command, args, options = {}) => spawnSync(command, args, { stdio: "inherit", ...options }).status === 0;

function must(command, args, options) {
  if (!ran(command, args, options)) throw new ReleaseError(`\`${command} ${args.join(" ")}\` failed.`);
}

function read(command, args) {
  const { status, stdout, stderr } = spawnSync(command, args, { encoding: "utf8" });
  if (status !== 0) throw new ReleaseError(`\`${command} ${args.join(" ")}\` failed: ${stderr.trim()}`);
  return stdout.trim();
}

// GET as JSON, or null on 404. Anything else is an error after four tries: a registry that is away must not read as
// "not published yet".
async function get(path) {
  let answer = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await sleep(Math.min(PAUSE_MS, attempt * 2_000));
    try {
      const response = await fetch(`${REGISTRY}${path}`, { signal: AbortSignal.timeout(30_000) });
      if (response.status === 404) return null;
      if (response.ok) return await response.json();
      answer = `answered ${response.status}`;
    } catch (error) {
      answer = `failed: ${error.cause?.message ?? error.message}`;
    }
  }
  throw new ReleaseError(`GET ${REGISTRY}${path} ${answer}, so nothing more is done.`);
}

const pathOf = (name) => `/${name.replace("/", "%2f")}`;
const onNpm = (name, version) => get(`${pathOf(name)}/${version}`);

// The notes of one version: its section of CHANGELOG.md without the heading, up to the next version.
export function notesOf(changelog, version) {
  const lines = changelog.split("\n");
  const heading = new RegExp(`^#{1,2} \\[?${version.replaceAll(".", "\\.")}(?![\\d.-])`);
  let fenced = false;
  let start = -1;
  let end = lines.length;
  for (const [i, line] of lines.entries()) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    if (start === -1) {
      if (heading.test(line)) start = i;
    } else if (/^#{1,2}\s/.test(line)) {
      end = i;
      break;
    }
  }
  return start === -1 ? "" : lines.slice(start + 1, end).join("\n").trim();
}

// Shows npm the identity GitHub gives this job. npm answers with a key for a few minutes when the package's settings
// name this workflow; the key is not kept, `npm publish` asks for its own.
async function trust(name) {
  const version = read("npm", ["--version"]);
  const have = version.split(".").map(Number);
  const order = OLDEST_NPM.map((part, i) => have[i] - part).find((difference) => difference !== 0) ?? 0;
  if (order < 0) throw new ReleaseError(`npm ${version} cannot publish without a key; it takes ${OLDEST_NPM.join(".")} or newer.`);

  const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: token } = process.env;
  if (!url || !token) throw new ReleaseError("GitHub gave this job no identity to show npm: it needs the permission `id-token: write`.");
  const signal = () => AbortSignal.timeout(30_000);
  const audience = encodeURIComponent("npm:registry.npmjs.org");
  const identity = await fetch(`${url}&audience=${audience}`, { headers: { authorization: `bearer ${token}` }, signal: signal() });
  if (!identity.ok) throw new ReleaseError(`GitHub did not hand out this job's identity (${identity.status}).`);
  const { value } = await identity.json();
  const answer = await fetch(`${REGISTRY}/-/npm/v1/oidc/token/exchange/package/${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { authorization: `Bearer ${value}` },
    signal: signal(),
  });
  if (!answer.ok) throw new ReleaseError(`npm does not accept this workflow for ${name} (${answer.status}). ${howToAllow(name)}`);
  say(`npm accepts this workflow for ${name}`);
}

// Publishes from a clean checkout of the tag, never from the work tree: what npm gets is what the tag says. It is a
// clone and not a `git worktree`, because npm reads the commit it stores with a version (`gitHead`) from .git/HEAD.
// `npm publish` runs prepublishOnly, which builds the package and checks its files.
async function publish(tag, name, version) {
  const dir = mkdtempSync(join(tmpdir(), "release-"));
  try {
    must("git", ["-c", "advice.detachedHead=false", "clone", "--quiet", "--shared", "--branch", tag, ".", dir]);
    const tagged = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (tagged.name !== name || tagged.version !== version) {
      throw new ReleaseError(`${tag} holds ${tagged.name}@${tagged.version}, not ${name}@${version}; nothing was published.`);
    }
    must("npm", ["ci", "--no-audit", "--no-fund"], { cwd: dir });
    if (ran("npm", ["publish", "--registry", REGISTRY], { cwd: dir })) return;
    // The answer can get lost after npm took the package.
    if (await onNpm(name, version)) return;
    throw new ReleaseError(`npm did not take ${name}@${version}. If it asked for a code or a sign-in: ${howToAllow(name)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// What still keeps people from installing the version, or "" when nothing does. A version published just now must also be
// `latest`, which is what a plain `npm install` takes; an older one need not be, an owner may have moved it on purpose.
async function installProblem(name, version, isNew) {
  const manifest = await onNpm(name, version);
  if (!manifest) return "npm does not show it";
  const latest = isNew ? (await get(`/-/package${pathOf(name)}/dist-tags`))?.latest : version;
  if (latest !== version) return `npm's \`latest\` is ${latest}`;
  const file = await fetch(manifest.dist.tarball, { signal: AbortSignal.timeout(60_000) }).catch((error) => ({ status: error.message }));
  if (!file.ok) return `its file cannot be downloaded (${file.status})`;
  const hash = createHash("sha512").update(Buffer.from(await file.arrayBuffer())).digest("base64");
  if (!manifest.dist.integrity.split(" ").includes(`sha512-${hash}`)) return "its file is not the one npm signed for";

  const dir = mkdtempSync(join(tmpdir(), "install-"));
  try {
    writeFileSync(join(dir, "package.json"), '{ "private": true }\n');
    const install = ["install", `${name}@${version}`, "--prefer-online", "--no-audit", "--no-fund", "--registry", REGISTRY];
    if (!ran("npm", install, { cwd: dir })) return "`npm install` fails";
    if (!ran("node", ["-e", `require(${JSON.stringify(name)})`], { cwd: dir })) return "`require` of it fails";
    if (!ran("node", ["--input-type=module", "-e", `await import(${JSON.stringify(name)})`], { cwd: dir })) return "`import` of it fails";
    return "";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function installable(name, version, isNew) {
  const end = Date.now() + WAIT_MS;
  for (;;) {
    const problem = await installProblem(name, version, isNew);
    if (!problem) return say(`${name}@${version} installs from npm in an empty folder`);
    if (Date.now() + PAUSE_MS > end) {
      throw new ReleaseError(
        `${name}@${version} cannot be installed from npm: ${problem}. It may wait for an approval: npmjs.com, Staged Packages. ` +
          "After that, start this workflow again.",
      );
    }
    console.log(`Not installable yet: ${problem}. Asking again.`);
    await sleep(PAUSE_MS);
  }
}

function releaseOnGitHub(tag, version, dryRun) {
  const seen = spawnSync("gh", ["release", "view", tag, "--json", "url", "--jq", ".url"], { encoding: "utf8" });
  if (seen.status === 0) return say(`GitHub has the release: ${seen.stdout.trim()}`);
  if (!/release not found/i.test(seen.stderr ?? "")) throw new ReleaseError(`GitHub did not say whether ${tag} is released: ${seen.stderr}`);
  if (dryRun) return say(`GitHub has no release ${tag} yet; it would be made`);
  const notes = notesOf(read("git", ["show", `${tag}:CHANGELOG.md`]), version) || "See CHANGELOG.md.";
  must("gh", ["release", "create", tag, "--verify-tag", "--title", tag, "--notes-file", "-"], { input: notes, stdio: ["pipe", "inherit", "inherit"] });
  say(`Released ${tag} on GitHub`);
}

async function main(args) {
  const dryRun = args.includes("--dry-run");
  const { name } = JSON.parse(readFileSync("package.json", "utf8"));
  if (args[0] === "trust") {
    if (!dryRun) return trust(name);
    // A rehearsal goes on without npm's permission and says so.
    return trust(name).catch((error) => say(`Not ready to publish: ${error.message}`));
  }

  const tag = read("git", ["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*"]);
  const version = tag.slice(1);
  const isNew = !(await onNpm(name, version));
  if (isNew && dryRun) return say(`${name}@${version} is not on npm; it would be published`);
  if (isNew) await publish(tag, name, version);
  say(isNew ? `Published ${name}@${version} to npm` : `${name}@${version} is on npm`);
  await installable(name, version, isNew);
  releaseOnGitHub(tag, version, dryRun);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    if (!(error instanceof ReleaseError)) console.error(error);
    console.error(`::error::${error.message.replaceAll("%", "%25").replaceAll("\n", "%0A")}`);
    process.exitCode = 1;
  });
}

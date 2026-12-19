// Run after `npm run build`: every file that package.json names (main, module, types, each bin and each leaf of `exports`) must be
// in the package npm would publish, and a `types` target must be a declaration file. check-dist-types.mjs asks whether the file is
// on disk; this asks whether it is in the package, which differs for a path outside `files` and for one that a `files` entry drops.
//
//   node scripts/check-pack.mjs                   lists the package with `npm pack --dry-run` (nothing is written) and checks it
//   node scripts/check-pack.mjs --tarball <file>  checks a package file that already exists, such as one `npm pack` wrote
//
// The first form needs `npm`, the second `tar`. Exit: 0 every file is there, 1 a file is not (each one is named),
// 2 the package could not be read or the arguments are wrong.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const DECLARATION = /\.d\.[cm]?ts$/;
const USAGE = "usage: node scripts/check-pack.mjs [--tarball <file>]";

// What a command printed on its standard output; a failure throws, with the command's own standard error.
const output = (command, args) => execFileSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

// Every file the manifest names: where it is named, the path as written, and whether it must be a declaration file.
function targetsOf(manifest) {
  const found = [];
  const add = (field, file, types) => {
    if (typeof file === "string") found.push({ field, file, types });
  };
  add("main", manifest.main, false);
  add("module", manifest.module, false);
  add("types", manifest.types, true);
  const bins = typeof manifest.bin === "string" ? { [manifest.name]: manifest.bin } : (manifest.bin ?? {});
  for (const [name, file] of Object.entries(bins)) add(`bin ${name}`, file, false);
  const walk = (node, path, types) => {
    if (typeof node === "string") add(`exports ${path}`.trim(), node, types);
    else if (node && typeof node === "object") for (const [key, value] of Object.entries(node)) walk(value, `${path} ${key}`.trim(), types || key === "types");
  };
  walk(manifest.exports, "", false);
  return found;
}

const held = (files, file) => files.has(file.replace(/^\.\//, ""));

function problemsOf(targets, files) {
  const problems = [];
  for (const { field, file, types } of targets) {
    if (file.includes("*")) problems.push(`${file} (${field}): a pattern is not checked here, so name the file`);
    else if (!held(files, file)) problems.push(`${file} (${field}): not in the package`);
    if (types && !DECLARATION.test(file)) problems.push(`${file} (${field}): a types target must be a declaration file`);
  }
  return problems;
}

// The manifest and the paths of a package, from the directory the script runs in or from a package file.
function readPackage(tarball) {
  if (tarball) {
    const names = output("tar", ["-tzf", tarball]).split("\n").filter((name) => name !== "" && !name.endsWith("/"));
    return { manifest: JSON.parse(output("tar", ["-xzOf", tarball, "package/package.json"])), files: names.map((name) => name.replace(/^package\//, "")) };
  }
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  // npm 11 and earlier answer with an array of packages, npm 12 with an object keyed by package name: the values of either.
  const packed = Object.values(JSON.parse(output("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"])));
  const listed = packed.find((one) => one.name === manifest.name) ?? packed[0];
  if (!Array.isArray(listed?.files)) throw new Error("npm pack --dry-run --json listed no package");
  return { manifest, files: listed.files.map((entry) => entry.path) };
}

function main(args) {
  const tarball = args.length === 2 && args[0] === "--tarball" ? args[1] : null;
  if (args.length > 0 && tarball === null) {
    console.error(USAGE);
    return 2;
  }
  let manifest;
  let files;
  try {
    ({ manifest, files } = readPackage(tarball));
  } catch (error) {
    console.error(`check-pack: could not read the package: ${String(error.stderr || error.message).trim().split("\n")[0]}`);
    return 2;
  }
  const targets = targetsOf(manifest);
  const problems = problemsOf(targets, new Set(files));
  if (problems.length > 0) {
    console.error(`package.json names ${problems.length} file(s) that the package lacks or holds wrongly:\n${problems.map((problem) => `  ${problem}`).join("\n")}`);
    return 1;
  }
  console.log(`pack ok: ${new Set(targets.map(({ file }) => file)).size} targets in ${files.length} files`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));

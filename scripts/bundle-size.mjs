// Bundle size table of the README.
//
//   npm run build && node scripts/bundle-size.mjs --write    rewrites the block between the two markers of README.md
//   npm run build && node scripts/bundle-size.mjs --check    exits 1 when a row is more than 0.2 kB off the measurement (a gzip size: 1% of it, when that is more)
//
// Method: every entry of package.json `exports` (but ./package.json) is built from dist/ with esbuild, from a module
// that re-exports everything the entry exports, so nothing is tree-shaken; the sizes are minified bytes and gzip level 9.
import console from "node:console";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import process from "node:process";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { gzipSync } from "node:zlib";

export const START = "<!-- bundle-size:start -->";
export const END = "<!-- bundle-size:end -->";
/** kB a README number may differ from the measurement, in either column. */
export const TOLERANCE_KB = 0.2;
/** A gzip size may also differ by this share of the measured size, when that is more: gzip output differs a little between
 * zlib builds, while esbuild's minified output is the same everywhere. */
export const GZIP_SHARE = 0.01;

const root = new URL("../", import.meta.url);
const CLI_ROW = "codmir-logs";
const CLI_FILE = "dist/logs/cli.js";

/** Notes that follow a number in a row: what the measurement holds that the entry's name does not say. */
const GZ_NOTES = {
  "@codmir/sdk/logs/node": "with the line parsers and the redaction they use",
  "@codmir/sdk/feedback": "with the URL helpers it shares with tracing and the SDK version",
};
const ENTRY_NOTES = { [CLI_ROW]: " (the command, a Node program, not a page's bundle)" };

const kb = (bytes) => Math.round(bytes / 100) / 10;
const fmt = (n) => `${n.toFixed(1)} kB`;

// ---- pure functions: no build, no file ----

/** Rows of the table between the markers: `{ entry, min, gz, lazyMin?, lazyGz? }`, numbers in kB. */
export function parseTable(readme) {
  const start = readme.indexOf(START);
  const end = readme.indexOf(END);
  if (start === -1 || end === -1 || end < start) throw new Error(`README.md has no ${START} ... ${END} block`);
  const rows = [];
  for (const line of readme.slice(start, end).split("\n")) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    const entry = /`([^`]+)`/.exec(cells[0] ?? "")?.[1];
    if (!entry || cells.length < 3) continue; // the header and the separator have no backtick name
    const number = (cell, re) => {
      const m = re.exec(cell);
      return m ? Number(m[1]) : undefined;
    };
    const first = /^(\d+(?:\.\d+)?) kB/;
    const lazy = /plus (\d+(?:\.\d+)?) kB/;
    const row = { entry, min: number(cells[1], first), gz: number(cells[2], first) };
    const lazyMin = number(cells[1], lazy);
    const lazyGz = number(cells[2], lazy);
    if (lazyMin !== undefined) row.lazyMin = lazyMin;
    if (lazyGz !== undefined) row.lazyGz = lazyGz;
    rows.push(row);
  }
  return rows;
}

/** What is wrong between the README's rows and the measured ones: one line per problem, none when the table holds. */
export function compareRows(documented, measured, tolerance = TOLERANCE_KB) {
  const problems = [];
  const byEntry = new Map(documented.map((r) => [r.entry, r]));
  const near = (a, b, share) => Math.round(Math.abs(a - b) * 10) <= Math.round(Math.max(tolerance, b * share) * 10);
  const columns = [
    ["min", "minified", 0],
    ["gz", "gzip", GZIP_SHARE],
    ["lazyMin", "minified lazy chunk", 0],
    ["lazyGz", "gzip lazy chunk", GZIP_SHARE],
  ];
  for (const m of measured) {
    const d = byEntry.get(m.entry);
    if (!d) {
      problems.push(`${m.entry}: the README has no row for this entry`);
      continue;
    }
    for (const [key, name, share] of columns) {
      if (m[key] === undefined && d[key] === undefined) continue;
      if (m[key] === undefined) problems.push(`${m.entry}: the README gives a ${name} size of ${fmt(d[key])}, but the entry has none`);
      else if (d[key] === undefined) problems.push(`${m.entry}: the README gives no ${name} size, measured ${fmt(m[key])}`);
      else if (!near(d[key], m[key], share)) problems.push(`${m.entry}: ${name} is ${fmt(d[key])} in the README, measured ${fmt(m[key])}`);
    }
  }
  const known = new Set(measured.map((m) => m.entry));
  for (const d of documented) if (!known.has(d.entry)) problems.push(`${d.entry}: the README has a row for an entry that does not exist`);
  return problems;
}

/** The text between the markers, markers included. */
export function renderBlock({ version, esbuildVersion, rows, client }) {
  const lines = [
    START,
    `Measured on this repo after version ${version}: each built entry bundled with esbuild ${esbuildVersion} (\`--bundle --minify`,
    "--format=esm --platform=browser --splitting`; `/logs/node`, `/express`, `/hono`, `/nextjs/server`, `/remix/server` and",
    "`codmir-logs`, which are Node-only, with `--platform=node`, and `hono` left out) from a module that re-exports",
    "everything the entry exports, so nothing is tree-shaken, then compressed with gzip level 9, each file on its own.",
    "Importing less can only make it smaller.",
    "",
    "| Entry | Minified | Minified + gzip |",
    "| --- | --- | --- |",
  ];
  for (const r of rows) {
    const lazy = r.lazyMin === undefined ? "" : `, plus ${fmt(r.lazyMin)} for ${r.entry.endsWith("/replay") ? "rrweb" : "its lazy chunks"}`;
    const lazyGz = r.lazyGz === undefined ? "" : `, plus ${fmt(r.lazyGz)} for ${r.entry.endsWith("/replay") ? "rrweb" : "its lazy chunks"}`;
    const zod = r.zodMin ? `, ${fmt(r.zodMin)} of it zod` : "";
    const note = GZ_NOTES[r.entry] ? `, ${GZ_NOTES[r.entry]}` : "";
    lines.push(`| \`${r.entry}\`${ENTRY_NOTES[r.entry] ?? ""} | ${fmt(r.min)}${lazy}${zod} | ${fmt(r.gz)}${lazyGz}${note} |`);
  }
  lines.push(
    "",
    "The root's number holds zod only because it exports the two schemas, `CreateTicketSchema` and `CreateAgentTaskSchema`; an app",
    `that imports \`CodmirClient\` alone gets ${fmt(client.min)} minified (${fmt(client.gz)} gzip), ${client.zodMin ? `with ${fmt(client.zodMin)} of zod` : "with no zod"}.`,
    END,
  );
  return lines.join("\n");
}

/** The README with the block between the markers replaced. */
export function replaceBlock(readme, block) {
  const start = readme.indexOf(START);
  const end = readme.indexOf(END);
  if (start === -1 || end === -1 || end < start) throw new Error(`README.md has no ${START} ... ${END} block`);
  return readme.slice(0, start) + block + readme.slice(end + END.length);
}

// ---- measuring: needs a build ----

/** Entry name to the built file its `import` condition points at. */
export function entriesOf(pkg) {
  const out = [];
  for (const [key, value] of Object.entries(pkg.exports)) {
    if (key === "./package.json") continue;
    out.push({ entry: key === "." ? "@codmir/sdk" : `@codmir/sdk/${key.slice(2)}`, file: value.import.default, key });
  }
  return out;
}

const NODE_ONLY = new Set(["./logs/node", "./express", "./hono", "./nextjs/server", "./remix/server"]);

// `contents` is a module source; `file` builds that file itself (a bare import of it would be dropped: the package says `sideEffects: false`).
async function bundle(esbuild, { contents, file }, { platform, external }) {
  const browser = platform === "browser";
  const result = await esbuild.build({
    ...(file ? { entryPoints: [file] } : { stdin: { contents, resolveDir: fileURLToPath(root), loader: "js", sourcefile: "entry.js" } }),
    bundle: true,
    minify: true,
    format: "esm",
    platform,
    splitting: browser,
    outdir: "out",
    write: false,
    metafile: true,
    logLevel: "silent",
    external,
  });
  const files = new Map(result.outputFiles.map((f) => [pathKey(f.path), f.contents]));
  const outputs = result.metafile.outputs;
  const entryOut = Object.keys(outputs).find((k) => outputs[k].entryPoint);
  // The entry is its file and what that file imports statically; what only a dynamic import reaches is a lazy chunk.
  const loaded = new Set();
  const walk = (k) => {
    if (loaded.has(k)) return;
    loaded.add(k);
    for (const i of outputs[k].imports) if (i.kind === "import-statement" && outputs[i.path]) walk(i.path);
  };
  walk(entryOut);
  const lazy = Object.keys(outputs).filter((k) => !loaded.has(k) && k.endsWith(".js"));
  const size = (keys) => {
    let min = 0;
    let gz = 0;
    for (const k of keys) {
      const bytes = files.get(pathKey(k));
      min += bytes.length;
      gz += gzipSync(bytes, { level: 9 }).length;
    }
    return { min, gz };
  };
  let zod = 0;
  for (const o of Object.values(outputs)) {
    for (const [file, input] of Object.entries(o.inputs)) if (file.includes("node_modules/zod/")) zod += input.bytesInOutput;
  }
  const entrySize = size(loaded);
  const lazySize = size(lazy);
  const row = { min: kb(entrySize.min), gz: kb(entrySize.gz), zodMin: kb(zod) };
  if (lazy.length > 0) {
    row.lazyMin = kb(lazySize.min);
    row.lazyGz = kb(lazySize.gz);
  }
  return row;
}

// esbuild names outputs relative in the metafile and absolutely in outputFiles: compare on the file name.
const pathKey = (p) => p.split("/").pop();

export async function measureAll() {
  const require = createRequire(import.meta.url);
  const esbuild = require("esbuild");
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  const external = Object.keys(pkg.peerDependencies ?? {});
  const dist = (file) => fileURLToPath(new URL(file, root));
  const rows = [];
  for (const { entry, file, key } of entriesOf(pkg)) {
    const platform = NODE_ONLY.has(key) ? "node" : "browser";
    const spec = JSON.stringify(dist(file));
    let measured;
    try {
      // The root and /client also export a default; the other entries have none, and esbuild refuses the line.
      measured = await bundle(esbuild, { contents: `export * from ${spec};\nexport { default } from ${spec};` }, { platform, external });
    } catch {
      measured = await bundle(esbuild, { contents: `export * from ${spec};` }, { platform, external });
    }
    rows.push({ entry, ...measured });
  }
  const cli = await bundle(esbuild, { file: dist(CLI_FILE) }, { platform: "node", external });
  rows.push({ entry: CLI_ROW, ...cli });
  const client = await bundle(
    esbuild,
    { contents: `import { CodmirClient } from ${JSON.stringify(dist(pkg.exports["."].import.default))};\nnew CodmirClient({ apiKey: "k" });` },
    { platform: "browser", external },
  );
  return { version: pkg.version, esbuildVersion: require("esbuild/package.json").version, rows, client };
}

async function main(args) {
  const readmeUrl = new URL("README.md", root);
  const readme = readFileSync(readmeUrl, "utf8");
  const mode = args.includes("--write") ? "write" : args.includes("--check") ? "check" : null;
  if (!mode) {
    console.error("usage: node scripts/bundle-size.mjs --write | --check (after npm run build)");
    return 2;
  }
  let measured;
  try {
    measured = await measureAll();
  } catch (error) {
    console.error(`could not measure: ${error instanceof Error ? error.message : error}\nRun npm run build first.`);
    return 2;
  }
  if (mode === "write") {
    writeFileSync(readmeUrl, replaceBlock(readme, renderBlock(measured)));
    console.log(`README.md: ${measured.rows.length} rows written, esbuild ${measured.esbuildVersion}`);
    return 0;
  }
  const problems = compareRows(parseTable(readme), measured.rows);
  if (problems.length > 0) {
    // In GitHub Actions each problem is also an annotation, so a pull request shows which row is off.
    if (process.env.GITHUB_ACTIONS === "true") {
      for (const p of problems) console.log(`::error title=Bundle size::${p.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`);
    }
    console.error(`The README's bundle size table is off by more than ${TOLERANCE_KB} kB (a gzip size: ${GZIP_SHARE * 100}% of it, when that is more), or its rows differ:\n${problems.map((p) => `  ${p}`).join("\n")}\nRun npm run build, then node scripts/bundle-size.mjs --write.`);
    return 1;
  }
  console.log(`bundle size table ok: ${measured.rows.length} rows within ${TOLERANCE_KB} kB (a gzip size: ${GZIP_SHARE * 100}%, when that is more)`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}

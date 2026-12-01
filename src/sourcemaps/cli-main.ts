/**
 * The `codmir-sourcemaps` command: `inject` stamps built scripts and their maps with one debug id, `upload` sends the
 * stamped maps to Codmir. Node built-ins only. The token is read from `CODMIR_AUTH_TOKEN` and used in one request header:
 * it is never printed, never part of a message and never in a URL, and there is no flag for it.
 */
import { statSync } from "node:fs";
import { clean } from "./files";
import { injectDir } from "./inject";
import { uploadDir, type UploadResult } from "./upload";

declare const __SDK_VERSION__: string | undefined;
const VERSION = typeof __SDK_VERSION__ === "string" ? __SDK_VERSION__ : "0.0.0";

const DEFAULT_BASE_URL = "https://www.codmir.com/api/v1";

const HELP = `codmir-sourcemaps: give built scripts and their source maps one debug id, and upload the maps.

Usage
  codmir-sourcemaps inject <dir> [--dry-run]
  codmir-sourcemaps upload <dir> --project <id> [--url <base>] [--dry-run]

inject   Walks <dir> for .js, .mjs and .cjs files with a local map. Each gets a one-line snippet and a
         "//# debugId=<id>" comment, placed before a trailing sourceMappingURL comment, and its map gets "debugId".
         A file that already has a debugId comment keeps it. Run it after the bundler, and again safely.
upload   Sends every .map under <dir> that has a debugId, gzipped, one at a time.

Options
  --project <id>   the project (or CODMIR_PROJECT_ID)
  --url <base>     the API base (or CODMIR_API_URL), default ${DEFAULT_BASE_URL}
  --dry-run        print what would happen; write and send nothing
  --help, --version

The token is read from CODMIR_AUTH_TOKEN only (a signed-in user's token; the public ingest key is refused).

Exit codes: 0 done, 1 a file failed or the upload stopped, 2 wrong call.
`;

const USAGE_UPLOAD = "usage: codmir-sourcemaps upload <dir> --project <id> [--url <base>] [--dry-run]  (token in CODMIR_AUTH_TOKEN)";

export interface CliIo {
  stdout: { write(s: string): unknown };
  stderr: { write(s: string): unknown };
  env: Record<string, string | undefined>;
}

interface Args {
  command?: string;
  dir?: string;
  project?: string;
  url?: string;
  dryRun: boolean;
  help: boolean;
  version: boolean;
}

/** Reads the arguments. A bad one is named by its flag only, never by its value. */
function parse(argv: string[]): Args | string {
  const args: Args = { dryRun: false, help: false, version: false };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--version") args.version = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--project" || a === "--url" || a.startsWith("--project=") || a.startsWith("--url=")) {
      const name = a.startsWith("--project") ? "project" : "url";
      const eq = a.indexOf("=");
      const value = eq === -1 ? argv[++i] : a.slice(eq + 1);
      if (!value) return `--${name} needs a value`;
      args[name] = value;
    } else if (a.startsWith("-") && a !== "-") return `unknown option ${clean(a.split("=")[0])}`;
    else positional.push(a);
  }
  [args.command, args.dir] = positional;
  if (positional.length > 2) return "too many arguments";
  return args;
}

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Runs the command and returns its exit code. Never throws for a bad call or a failed file. */
export async function main(argv: string[], io: CliIo): Promise<number> {
  const out = (s: string): void => void io.stdout.write(`${s}\n`);
  const err = (s: string): void => void io.stderr.write(`${s}\n`);
  const args = parse(argv);
  if (typeof args === "string") {
    err(`codmir-sourcemaps: ${args}. Try --help.`);
    return 2;
  }
  if (args.help) {
    io.stdout.write(HELP);
    return 0;
  }
  if (args.version) {
    out(VERSION);
    return 0;
  }
  if (args.command !== "inject" && args.command !== "upload") {
    err("usage: codmir-sourcemaps <inject|upload> <dir>. Try --help.");
    return 2;
  }

  if (args.command === "inject") {
    if (!args.dir) {
      err("usage: codmir-sourcemaps inject <dir> [--dry-run]");
      return 2;
    }
    if (args.project !== undefined || args.url !== undefined) {
      err("codmir-sourcemaps: inject takes no --project or --url. Try --help.");
      return 2;
    }
    if (!isDir(args.dir)) {
      err("codmir-sourcemaps: the folder is not readable.");
      return 2;
    }
    const results = injectDir(args.dir, args.dryRun);
    const count = { injected: 0, kept: 0, skipped: 0, error: 0 };
    for (const r of results) {
      count[r.status]++;
      const verb = args.dryRun && r.status === "injected" ? "would inject" : r.status;
      out(r.status === "skipped" || r.status === "error" ? `${verb} ${r.path} (${r.why})` : `${verb} ${r.path} ${r.id}${r.why ? ` (${r.why})` : ""}`);
    }
    out(`${args.dryRun ? "dry run: " : ""}injected ${count.injected}, kept ${count.kept}, skipped ${count.skipped}, errors ${count.error}`);
    return count.error > 0 ? 1 : 0;
  }

  const project = args.project ?? io.env.CODMIR_PROJECT_ID;
  const token = io.env.CODMIR_AUTH_TOKEN;
  if (!args.dir || !project || !token) {
    err(USAGE_UPLOAD);
    if (!token) err("codmir-sourcemaps: CODMIR_AUTH_TOKEN is not set.");
    return 2;
  }
  const baseUrl = (args.url ?? io.env.CODMIR_API_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    err("codmir-sourcemaps: the API base is not a URL.");
    return 2;
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if (base.protocol !== "https:" && !(base.protocol === "http:" && loopback)) {
    err("codmir-sourcemaps: the API base must be https (http only for localhost): the token is not sent in the clear.");
    return 2;
  }
  if (base.username || base.password) {
    err("codmir-sourcemaps: the API base must not hold a user name or password.");
    return 2;
  }
  if (!isDir(args.dir)) {
    err("codmir-sourcemaps: the folder is not readable.");
    return 2;
  }

  const line = (r: UploadResult): string => {
    const label = r.status === "stored" ? "already stored" : r.status === "would" ? "would upload" : r.status;
    return r.status === "skipped" || (r.status === "failed" && !r.id) ? `${label} ${r.path} (${r.why})` : `${label} ${r.path} ${r.id}${r.why ? ` (${r.why})` : ""}`;
  };
  const report = await uploadDir({ dir: args.dir, projectId: project, baseUrl, token, dryRun: args.dryRun, onResult: (r) => out(line(r)) });
  const n = (s: UploadResult["status"]): number => report.results.filter((r) => r.status === s).length;
  if (report.stopped) out(`stopped: ${report.stopped}; the remaining maps were not sent`);
  out(`${args.dryRun ? "dry run: " : ""}uploaded ${n("uploaded")}, already stored ${n("stored")}, failed ${n("failed")}`);
  return n("failed") > 0 || report.stopped ? 1 : 0;
}

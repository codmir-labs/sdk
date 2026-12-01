import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/** A debug id: a lowercase UUID, the form the server stores maps under. */
export const DEBUG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const CTRL = /[\x00-\x1f\x7f-\x9f]/g; // eslint-disable-line no-control-regex

/** A text as it may be printed: a file name can hold terminal commands, and none of them reaches the screen. */
export const clean = (s: unknown): string => String(s).replace(CTRL, "?");

/** Every regular file under `dir` whose name `keep` accepts, sorted. Symbolic links are never followed. */
export function walk(dir: string, keep: (name: string) => boolean): string[] {
  const out: string[] = [];
  const visit = (d: string): void => {
    const entries = readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const path = join(d, e.name);
      if (e.isDirectory()) visit(path);
      else if (e.isFile() && keep(e.name)) out.push(path);
    }
  };
  visit(dir);
  return out;
}

/** The path as printed: relative to `root`, with `/` on every platform. */
export const display = (root: string, path: string): string => clean(relative(root, path).split(sep).join("/"));

/** True when `path` (once its links are resolved) is inside `realRoot`. */
export function inside(realRoot: string, path: string): boolean {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return false;
  }
  const rel = relative(realRoot, real);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !/^[a-zA-Z]:/.test(rel) && !rel.startsWith(sep);
}

/** Writes `data` to a temp file beside `path`, then renames it over `path`; the mode of the old file stays. */
export function writeAtomic(path: string, data: string): void {
  const tmp = join(dirname(path), `.${randomBytes(6).toString("hex")}.codmir-tmp`);
  try {
    const mode = lstatSync(path).mode & 0o7777;
    writeFileSync(tmp, data, { flag: "wx", mode });
    chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // the temp file was never made
    }
    throw err;
  }
}

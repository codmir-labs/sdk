import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { clean, DEBUG_ID, display, inside, walk, writeAtomic } from "./files";
import { debugIdComment, debugIdSnippet } from "./snippet";

export interface InjectResult {
  status: "injected" | "kept" | "skipped" | "error";
  /** Path relative to the folder, `/`-separated. */
  path: string;
  id?: string;
  why?: string;
}

const SCRIPT = /\.(?:js|mjs|cjs)$/;
const URL_COMMENT = /^\/\/[#@][ \t]*sourceMappingURL=([^\r\n]*)/gm;
const ID_COMMENT = /^\/\/# debugId=([^\r\n]*)/gm;

const lastMatch = (re: RegExp, text: string): RegExpExecArray | undefined => {
  let last: RegExpExecArray | undefined;
  for (const m of text.matchAll(re)) last = m;
  return last;
};

const safeDecode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

type Found = { map: string } | { skip: string };

/** The local map of a script: the file its last `sourceMappingURL` comment names, else a sibling `<file>.map`. */
function findMap(realRoot: string, file: string, text: string): Found {
  const comment = lastMatch(URL_COMMENT, text);
  if (comment) {
    const url = comment[1].trim();
    if (/^data:/i.test(url)) return { skip: "data: URL map" };
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//")) return { skip: "remote source map URL" };
    const named = resolve(dirname(file), safeDecode(url.replace(/[?#].*$/, "")));
    if (url !== "" && existsSync(named) && lstatSync(named).isFile()) return inside(realRoot, named) ? { map: named } : { skip: "map path leaves the folder" };
  }
  const sibling = `${file}.map`;
  if (existsSync(sibling) && lstatSync(sibling).isFile()) return inside(realRoot, sibling) ? { map: sibling } : { skip: "map path leaves the folder" };
  return { skip: comment ? "the source map comment names no file here" : "no source map" };
}

/** The map as JSON text again: same indentation and final newline as it had, with `debugId` added last. */
function withDebugId(raw: string, map: Record<string, unknown>, id: string): string {
  const indent = /^\s*\{\r?\n([ \t]+)"/.exec(raw)?.[1];
  const json = JSON.stringify({ ...map, debugId: id }, null, indent);
  return /\r?\n$/.test(raw) ? `${json}\n` : json;
}

/** The script with the snippet and the id comment added: before a trailing `sourceMappingURL` comment, else at the end. */
function withSnippet(text: string, id: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const added = `${debugIdSnippet(id)}${eol}${debugIdComment(id)}${eol}`;
  const comment = lastMatch(URL_COMMENT, text);
  if (comment && /^\s*$/.test(text.slice(comment.index + comment[0].length))) return text.slice(0, comment.index) + added + text.slice(comment.index);
  return text === "" || text.endsWith("\n") ? text + added : text + eol + added;
}

function injectFile(root: string, realRoot: string, file: string, dryRun: boolean): InjectResult {
  const path = display(root, file);
  const text = readFileSync(file, "utf8");
  const found = findMap(realRoot, file, text);
  if ("skip" in found) return { status: "skipped", path, why: found.skip };

  const rawMap = readFileSync(found.map, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMap);
  } catch {
    return { status: "error", path, why: "the map is not valid JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { status: "error", path, why: "the map is not a JSON object" };
  const map = parsed as Record<string, unknown>;

  const mapId = map.debugId;
  if (mapId !== undefined && (typeof mapId !== "string" || !DEBUG_ID.test(mapId))) return { status: "error", path, why: "the map's debugId is not a lowercase UUID" };

  const comment = lastMatch(ID_COMMENT, text);
  const fileId = comment?.[1].trim();
  if (fileId !== undefined && !DEBUG_ID.test(fileId)) return { status: "error", path, why: "the debugId comment is not a lowercase UUID" };
  if (fileId !== undefined && mapId !== undefined && mapId !== fileId) return { status: "error", path, why: `the map has a different debugId (${clean(mapId)})` };

  // A script with no id takes the one its map already has, else a fresh one.
  const id = fileId ?? mapId ?? randomUUID();
  if (!dryRun) {
    // The map first: if the run stops between the two writes, the next run finds the id in the map and reuses it.
    if (mapId === undefined) writeAtomic(found.map, withDebugId(rawMap, map, id));
    if (fileId === undefined) writeAtomic(file, withSnippet(text, id));
  }
  if (fileId !== undefined) return { status: "kept", path, id, ...(mapId === undefined ? { why: "debugId written to the map" } : {}) };
  return { status: "injected", path, id };
}

/** Stamps every script under `dir` that has a local map; see `codmir-sourcemaps --help`. */
export function injectDir(dir: string, dryRun = false): InjectResult[] {
  const root = resolve(dir);
  const realRoot = realpathSync(root);
  return walk(root, (name) => SCRIPT.test(name)).map((file) => {
    try {
      return injectFile(root, realRoot, file, dryRun);
    } catch (err) {
      return { status: "error", path: display(root, file), why: clean((err as NodeJS.ErrnoException).code ?? "the file could not be read or written") };
    }
  });
}

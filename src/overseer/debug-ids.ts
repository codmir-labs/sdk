import { parseStackTrace } from "./stack";
import type { DebugImage, OverseerEvent, StackFrame } from "./index";

/**
 * The debug ids of the bundles an event's stack runs through. `codmir-sourcemaps inject` leaves a registry at runtime,
 * `globalThis.__codmirDebugIds`, that maps the stack string taken while a stamped file ran to that file's debug id. The
 * first frame with a file in such a stack names the stamped file itself, so it is read the way an event's own frames
 * are, and an event frame in that file gets the file's id. Any script can write the registry: every key and value is
 * checked here, and a registry that cannot be read is an empty one.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The most images an event carries, and the longest `code_file`, as the platform accepts them. */
const MAX_IMAGES = 100;
const MAX_CODE_FILE = 2048;
/** A key longer than any real stack of the snippet is not read. */
const MAX_KEY = 32768;

/** Where the snippet writes the registry, in the order it looks. */
function registry(): object | undefined {
  const scopes: Array<() => unknown> = [
    () => globalThis,
    () => (typeof self !== "undefined" ? self : undefined),
    () => (typeof window !== "undefined" ? window : undefined),
    () => (typeof global !== "undefined" ? global : undefined),
  ];
  for (const scope of scopes) {
    try {
      const found = (scope() as { __codmirDebugIds?: unknown } | undefined)?.__codmirDebugIds;
      if (found !== null && typeof found === "object") return found;
    } catch {
      // A hostile getter: this scope has no registry.
    }
  }
  return undefined;
}

let cachedFrom: object | undefined;
let cachedKeys = -1;
let cached: Map<string, string> = new Map();

/** The stamped files that have run so far: file name as an event frame spells it, to the file's debug id. Never throws. */
export function debugIdsByFile(): Map<string, string> {
  try {
    const reg = registry();
    if (!reg) return new Map();
    const keys = Object.keys(reg);
    if (reg === cachedFrom && keys.length === cachedKeys) return cached;
    const files = new Map<string, string>();
    for (const key of keys) {
      if (key.length > MAX_KEY) continue;
      try {
        const id = (reg as Record<string, unknown>)[key];
        if (typeof id !== "string" || !UUID.test(id)) continue;
        const file = parseStackTrace(key).find((f) => f.filename)?.filename;
        if (file) files.set(file, id);
      } catch {
        // One unreadable entry does not hide the others.
      }
    }
    cachedFrom = reg;
    cachedKeys = keys.length;
    cached = files;
    return files;
  } catch {
    return new Map();
  }
}

/** `debug_meta` for an event: one image per distinct stamped file in its exception's frames, then its causes' frames. */
export function debugMetaFor(event: OverseerEvent): { images: DebugImage[] } | undefined {
  try {
    const exception = event.exception;
    if (!exception) return undefined;
    const lists: Array<StackFrame[] | undefined> = [exception.stacktrace];
    if (Array.isArray(exception.causes)) for (const cause of exception.causes) lists.push(cause?.stacktrace);
    const files = debugIdsByFile();
    if (files.size === 0) return undefined;
    const images: DebugImage[] = [];
    const seen = new Set<string>();
    for (const frames of lists) {
      if (!Array.isArray(frames)) continue;
      for (const frame of frames) {
        const file = frame?.filename;
        if (typeof file !== "string" || seen.has(file)) continue;
        seen.add(file);
        const id = files.get(file);
        if (!id || file.length > MAX_CODE_FILE) continue;
        images.push({ type: "sourcemap", code_file: file, debug_id: id });
        if (images.length >= MAX_IMAGES) return { images };
      }
    }
    return images.length ? { images } : undefined;
  } catch {
    return undefined;
  }
}

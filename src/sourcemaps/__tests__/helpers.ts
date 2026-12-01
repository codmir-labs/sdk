import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach } from "vitest";

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fresh folder under the temp directory (`TMPDIR`), removed after the test. */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "codmir-sourcemaps-"));
  made.push(dir);
  return dir;
}

export function put(dir: string, path: string, content: string | Buffer): string {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

export const read = (dir: string, path: string): string => readFileSync(join(dir, path), "utf8");

export function sourceMap(over: Record<string, unknown> = {}): string {
  return JSON.stringify({ version: 3, file: "out.js", sources: ["src/a.ts"], names: ["a"], mappings: "AAAA,SAAS;AACT,CAAC", sourcesContent: ["export const a = 1;\n"], ...over }, null, 2) + "\n";
}

export const CHUNK_CODE = 'console.log("chunk");\nfunction f(){return 1}\nf();\n';

/**
 * Two chunks (one names its map in a comment, one has a sibling `.map`), a script with no map and a script with a
 * `data:` URL map.
 */
export function fixture(dir: string): void {
  put(dir, "assets/main.js", `${CHUNK_CODE}//# sourceMappingURL=maps/main.js.map\n`);
  put(dir, "assets/maps/main.js.map", sourceMap({ file: "main.js" }));
  put(dir, "assets/lazy.js", CHUNK_CODE.replace("chunk", "lazy").trimEnd()); // no final newline, no comment
  put(dir, "assets/lazy.js.map", sourceMap({ file: "lazy.js" }));
  put(dir, "assets/plain.js", 'console.log("plain");\n');
  put(dir, "assets/inline.js", `console.log("inline");\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(sourceMap()).toString("base64")}\n`);
}

export const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

/** The id on a script's `//# debugId=` line. */
export const commentId = (text: string): string | undefined => /^\/\/# debugId=(.*)$/m.exec(text)?.[1];

export function capture(): { stdout: { write(s: string): void }; stderr: { write(s: string): void }; all: () => string; out: () => string } {
  let out = "";
  let err = "";
  return { stdout: { write: (s) => void (out += s) }, stderr: { write: (s) => void (err += s) }, all: () => out + err, out: () => out };
}

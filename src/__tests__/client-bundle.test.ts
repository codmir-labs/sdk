/**
 * The API client needs one error class from the SDK, and that class once lived in the module that builds the zod
 * schemas, so every app bundle that used `CodmirClient` carried all of zod. These tests bundle from `src`, so no build
 * is needed; the built package is checked in browser-bundle.test.ts.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodmirClient } from "../client";
import { CodmirApiError as FromRoot } from "../index";
import { CodmirApiError as FromTypes } from "../types";

const root = fileURLToPath(new URL("../../", import.meta.url));

/** The files of `node_modules/zod/` that a browser bundle of `contents` keeps code from. */
async function zodFilesIn(contents: string): Promise<string[]> {
  const result = await build({
    stdin: { contents, resolveDir: root, loader: "ts" },
    absWorkingDir: root,
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    minify: true,
    metafile: true,
    logLevel: "silent",
  });
  const [output] = Object.values(result.metafile.outputs);
  return Object.entries(output.inputs)
    .filter(([file, input]) => input.bytesInOutput > 0 && file.includes("node_modules/zod/"))
    .map(([file]) => file);
}

describe("a bundle that uses the API client", () => {
  it("carries no zod when it comes from the root entry", async () => {
    const zod = await zodFilesIn(`import { CodmirClient } from "${root}src/index.ts";\nnew CodmirClient({ apiKey: "k" });\n`);
    expect(zod).toEqual([]);
  });

  it("carries no zod when it comes from the client entry", async () => {
    const zod = await zodFilesIn(`import { CodmirClient } from "${root}src/client.ts";\nnew CodmirClient({ apiKey: "k" });\n`);
    expect(zod).toEqual([]);
  });

  it("does carry zod when it uses a schema (the check can see zod)", async () => {
    const zod = await zodFilesIn(`import { CreateTicketSchema } from "${root}src/index.ts";\nCreateTicketSchema.safeParse({});\n`);
    expect(zod.length).toBeGreaterThan(0);
  });
});

describe("CodmirApiError", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is one class for the root entry and the types entry", () => {
    expect(FromRoot).toBe(FromTypes);
  });

  it("is what the client throws, and is both imports' instance", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500 })));
    const error = await new CodmirClient({ apiKey: "k" }).getProject("p").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(FromRoot);
    expect(error).toBeInstanceOf(FromTypes);
    expect((error as FromRoot).statusCode).toBe(500);
  });
});

describe("README Bundle size table", () => {
  it("has an @codmir/sdk row", () => {
    const readme = readFileSync(`${root}README.md`, "utf8");
    const table = readme.slice(readme.indexOf("## Bundle size"), readme.indexOf("## Requirements"));
    expect(table).toMatch(/^\| `@codmir\/sdk` \|/m);
  });
});

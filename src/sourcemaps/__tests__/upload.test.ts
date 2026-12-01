import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { gunzipSync } from "node:zlib";
import { main } from "../cli-main";
import { join } from "node:path";
import { capture, commentId, fixture, put, read, sourceMap, tempDir } from "./helpers";

const TOKEN = "tok_9f3a1c77e2b64d0a8c51_not_a_real_token";
const PROJECT = "proj_test_1";

interface Seen {
  method?: string;
  url?: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => (s.closeAllConnections(), s.close(done)))));
});

/** A mock of the upload route on loopback; `answer` picks the status for the nth request (from 0). */
async function mock(answer: (n: number, seen: Seen) => number = () => 201): Promise<{ base: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const s = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(s);
      res.statusCode = answer(seen.length - 1, s);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: res.statusCode < 300 }));
    });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`, seen };
}

/** `n` stamped maps, each under its own id. */
function stamped(dir: string, n: number): string[] {
  return Array.from({ length: n }, (_, i) => {
    const id = randomUUID();
    put(dir, `m${i}.js.map`, sourceMap({ debugId: id, file: `m${i}.js` }));
    return id;
  });
}

async function run(argv: string[], env: Record<string, string>): Promise<{ code: number; out: string; all: string; thrown: string[] }> {
  const io = capture();
  const thrown: string[] = [];
  let code = -1;
  try {
    code = await main(argv, { ...io, env });
  } catch (err) {
    thrown.push(err instanceof Error ? `${err.message}\n${err.stack}` : String(err));
  }
  return { code, out: io.out(), all: io.all(), thrown };
}

const env = (base: string): Record<string, string> => ({ CODMIR_AUTH_TOKEN: TOKEN, CODMIR_PROJECT_ID: PROJECT, CODMIR_API_URL: base });

describe("codmir-sourcemaps upload", () => {
  it("sends every map under its own debug id, gzipped, with the token as a bearer", async () => {
    const dir = tempDir();
    fixture(dir);
    expect((await run(["inject", dir], {})).code).toBe(0);
    const { base, seen } = await mock();
    const r = await run(["upload", dir], env(base));
    expect(r.code).toBe(0);
    expect(r.out).toContain("uploaded 2, already stored 0, failed 0");
    expect(seen).toHaveLength(2);
    const files = ["assets/maps/main.js.map", "assets/lazy.js.map"];
    for (const file of files) {
      const id = JSON.parse(read(dir, file)).debugId as string;
      const hit = seen.find((s) => s.url === `/api/v1/overseer/projects/${PROJECT}/sourcemaps/${id}`);
      expect(hit, file).toBeDefined();
      expect(hit!.method).toBe("PUT");
      expect(hit!.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(hit!.headers["content-type"]).toBe("application/gzip");
      expect(gunzipSync(hit!.body).toString("utf8")).toBe(read(dir, file));
      expect(commentId(read(dir, file.replace(/(\.js)\.map$/, "$1").replace("maps/", "")))).toBe(id);
    }
  });

  it("takes the project and base from flags, and the flags win over the environment", async () => {
    const dir = tempDir();
    const [id] = stamped(dir, 1);
    const { base, seen } = await mock();
    const r = await run(["upload", dir, "--project", "from_flag", "--url", `${base}/`], { ...env("http://127.0.0.1:9"), CODMIR_PROJECT_ID: "from_env" });
    expect(r.code).toBe(0);
    expect(seen.map((s) => s.url)).toEqual([`/api/v1/overseer/projects/from_flag/sourcemaps/${id}`]);
  });

  it("counts a 200 as already stored, not an error", async () => {
    const dir = tempDir();
    stamped(dir, 2);
    const { base } = await mock((n) => (n === 0 ? 200 : 201));
    const r = await run(["upload", dir], env(base));
    expect(r.code).toBe(0);
    expect(r.out).toContain("already stored m0.js.map");
    expect(r.out).toContain("uploaded 1, already stored 1, failed 0");
  });

  it("fails the one file on a 409 and on a 413, and goes on", async () => {
    const dir = tempDir();
    stamped(dir, 4);
    const { base, seen } = await mock((n) => [409, 413, 201, 201][n]);
    const r = await run(["upload", dir], env(base));
    expect(seen).toHaveLength(4);
    expect(r.code).toBe(1);
    expect(r.out).toContain("failed m0.js.map");
    expect(r.out).toContain("a different map is already stored under this debug id (409)");
    expect(r.out).toContain("failed m1.js.map");
    expect(r.out).toContain("uploaded 2, already stored 0, failed 2");
  });

  it.each([
    [401, "the token was refused (401)"],
    [404, "not a member of the project, or no such project (404)"],
    [503, "no storage configured (503)"],
  ])("stops the run on a %i", async (status, why) => {
    const dir = tempDir();
    stamped(dir, 3);
    const { base, seen } = await mock(() => status);
    const r = await run(["upload", dir], env(base));
    expect(seen).toHaveLength(1); // the other two were never tried
    expect(r.code).toBe(1);
    expect(r.out).toContain(`stopped: `);
    expect(r.out).toContain(why);
  });

  it("never sends a map over 4 MiB as gzipped", async () => {
    const dir = tempDir();
    const [small] = stamped(dir, 1);
    const big = randomUUID();
    put(dir, "big.js.map", sourceMap({ debugId: big, sourcesContent: [randomBytes(4 * 1024 * 1024 + 4096).toString("base64")] }));
    const { base, seen } = await mock();
    const r = await run(["upload", dir], env(base));
    expect(seen.map((s) => s.url?.split("/").pop())).toEqual([small]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/failed big\.js\.map .*cap, not sent/);
    expect(r.out).toContain("uploaded 1, already stored 0, failed 1");
  });

  it("lists a map with no debugId as skipped and sends nothing for it", async () => {
    const dir = tempDir();
    put(dir, "plain.js.map", sourceMap());
    const { base, seen } = await mock();
    const r = await run(["upload", dir], env(base));
    expect(seen).toHaveLength(0);
    expect(r.code).toBe(0);
    expect(r.out).toContain("skipped plain.js.map (no debugId: run inject first)");
    expect(r.out).toContain("uploaded 0, already stored 0, failed 0");
  });

  it("exits 2 with a usage line and sends nothing when the token or the project is missing", async () => {
    const dir = tempDir();
    stamped(dir, 1);
    const { base, seen } = await mock();
    const noToken = await run(["upload", dir], { CODMIR_PROJECT_ID: PROJECT, CODMIR_API_URL: base });
    const noProject = await run(["upload", dir], { CODMIR_AUTH_TOKEN: TOKEN, CODMIR_API_URL: base });
    const missingDir = await run(["upload", join(dir, "nope")], { CODMIR_PROJECT_ID: PROJECT }); // nothing is read before the check
    for (const r of [noToken, noProject, missingDir]) {
      expect(r.code).toBe(2);
      expect(r.all).toContain("usage: codmir-sourcemaps upload");
    }
    expect(noToken.all).toContain("CODMIR_AUTH_TOKEN is not set");
    expect(seen).toHaveLength(0);
  });

  it("has no token flag, and a refused one does not echo it", async () => {
    const dir = tempDir();
    stamped(dir, 1);
    const { base, seen } = await mock();
    const r = await run(["upload", dir, "--token", TOKEN, `--token=${TOKEN}`], env(base));
    expect(r.code).toBe(2);
    expect(r.all).toContain("unknown option --token");
    expect(r.all).not.toContain(TOKEN);
    expect(seen).toHaveLength(0);
  });

  it("will not send the token over http to another host", async () => {
    const dir = tempDir();
    stamped(dir, 1);
    const r = await run(["upload", dir], env("http://example.com/api/v1"));
    expect(r.code).toBe(2);
    expect(r.all).toContain("must be https");
  });

  it("--dry-run reads and prints, and sends nothing", async () => {
    const dir = tempDir();
    stamped(dir, 2);
    const { base, seen } = await mock();
    const r = await run(["upload", dir, "--dry-run"], env(base));
    expect(r.code).toBe(0);
    expect(seen).toHaveLength(0);
    expect(r.out).toMatch(/would upload m0\.js\.map [0-9a-f-]{36} \(\d+ bytes gzipped\)/);
  });

  describe("the token is a secret", () => {
    const runs: Array<[string, number]> = [
      ["a success run", 201],
      ["a 401 run", 401],
    ];
    it.each(runs)("never reaches stdout, stderr, a message or a URL on %s", async (_name, status) => {
      const dir = tempDir();
      stamped(dir, 2);
      const { base, seen } = await mock(() => status);
      const r = await run(["upload", dir, "--project", PROJECT], env(base));
      expect(r.code).toBe(status === 201 ? 0 : 1);
      expect(r.thrown).toEqual([]);
      expect(r.all.length).toBeGreaterThan(0);
      expect(r.all).not.toContain(TOKEN);
      expect(r.all).not.toMatch(/authorization|bearer/i);
      expect(seen.some((s) => s.url?.includes(TOKEN))).toBe(false);
      expect(seen[0].headers.authorization).toBe(`Bearer ${TOKEN}`); // it did reach the server, in the header only
    });

    it("never reaches the output when the server cannot be reached", async () => {
      const dir = tempDir();
      stamped(dir, 1);
      const { base } = await mock();
      for (const s of servers.splice(0)) await new Promise((done) => (s.closeAllConnections(), s.close(done)));
      const r = await run(["upload", dir], env(base));
      expect(r.code).toBe(1);
      expect(r.out).toContain("network error");
      expect(r.thrown).toEqual([]);
      expect(r.all).not.toContain(TOKEN);
    });
  });
});

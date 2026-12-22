/** scripts/check-api-routes.mjs: which routes of the client's list an OpenAPI document lacks. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { missingRoutes } from "../../scripts/check-api-routes.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/check-api-routes.mjs", import.meta.url));
const { routes } = JSON.parse(readFileSync(fileURLToPath(new URL("./__fixtures__/api-routes.json", import.meta.url)), "utf8")) as {
  routes: { method: string; path: string }[];
};

/** An OpenAPI document that has these routes, with other parameter names than the list. */
function specOf(list: { method: string; path: string }[]) {
  const paths: Record<string, Record<string, object>> = { "/api/v1/other": { get: {} } };
  for (const { method, path } of list) {
    const renamed = path.replace(/\{\w+\}/g, "{someOtherName}");
    paths[renamed] = { ...paths[renamed], [method.toLowerCase()]: {} };
  }
  return { openapi: "3.1.0", paths };
}

describe("missingRoutes", () => {
  it("finds every route, whatever the parameters are called", () => {
    expect(missingRoutes(routes, specOf(routes))).toEqual([]);
  });

  it("names a route that is gone", () => {
    const gone = { method: "GET", path: "/api/v1/ticket/{id}" };
    expect(missingRoutes(routes, specOf(routes.filter((r) => r.path !== gone.path)))).toEqual([gone]);
  });

  it("names a method that is gone while its path is still there", () => {
    const spec = specOf(routes.filter((r) => r.method !== "DELETE"));
    expect(Object.keys(spec.paths)).toContain("/api/v1/tickets/{someOtherName}");
    expect(missingRoutes(routes, spec)).toEqual([{ method: "DELETE", path: "/api/v1/tickets/{id}" }]);
  });
});

describe("the command", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const fileWith = (content: string) => {
    const dir = mkdtempSync(join(tmpdir(), "api-routes-"));
    made.push(dir);
    writeFileSync(join(dir, "openapi.json"), content);
    return join(dir, "openapi.json");
  };
  const run = (args: string[], input = "") => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", input });
    return { status, stdout, stderr };
  };

  it("exits 0 with one line when every route is there, from a file and from stdin", () => {
    const spec = JSON.stringify(specOf(routes));
    const ok = { status: 0, stdout: "api routes ok: the document has all 13\n", stderr: "" };
    expect(run([fileWith(spec)])).toEqual(ok);
    expect(run([], spec)).toEqual(ok);
  });

  it("exits 1 and prints each route that is missing", () => {
    const spec = specOf(routes.filter((r) => r.method !== "PATCH"));
    const { status, stdout } = run([fileWith(JSON.stringify(spec))]);
    expect(status).toBe(1);
    expect(stdout).toBe("missing: PATCH /api/v1/tickets/{id}\nmissing: PATCH /api/v1/project/{projectId}/test-cases/{number}\n");
  });

  it.each([["{}", "no `paths`"], ["null", "no `paths`"], ["<html>", "could not read"]])("exits 1 for %s", (content, says) => {
    const { status, stderr } = run([fileWith(content)]);
    expect(status).toBe(1);
    expect(stderr).toContain(says);
  });
});

#!/usr/bin/env node
// Asks an OpenAPI document whether it still has every route the API client calls. The routes are in
// src/__tests__/__fixtures__/api-routes.json. This script makes no request itself:
//
//   curl -s https://www.codmir.com/api/v1/openapi | node scripts/check-api-routes.mjs
//   node scripts/check-api-routes.mjs <file>
//
// Prints each route the document lacks and exits 1 when there is one, or when the input is no OpenAPI document.
import console from "node:console";
import { readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL, URL } from "node:url";

const LIST = new URL("../src/__tests__/__fixtures__/api-routes.json", import.meta.url);

/** A path with every parameter name left out: `{id}` here may be `{ticketId}` there. */
const shape = (path) => path.replace(/\{[^{}]*\}/g, "{}");

/** The routes (`{ method, path }`) that the OpenAPI document `spec` does not have. */
export function missingRoutes(routes, spec) {
  const known = new Set();
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const method of Object.keys(item ?? {})) known.add(`${method.toUpperCase()} ${shape(path)}`);
  }
  return routes.filter(({ method, path }) => !known.has(`${method.toUpperCase()} ${shape(path)}`));
}

function main([file]) {
  let spec;
  try {
    spec = JSON.parse(readFileSync(file ?? 0, "utf8"));
  } catch (error) {
    console.error(`could not read the OpenAPI document: ${error instanceof Error ? error.message : error}`);
    return 1;
  }
  if (typeof spec?.paths !== "object" || spec.paths === null) {
    console.error("the input is not an OpenAPI document: it has no `paths`");
    return 1;
  }
  const { routes } = JSON.parse(readFileSync(LIST, "utf8"));
  const missing = missingRoutes(routes, spec);
  for (const { method, path } of missing) console.log(`missing: ${method} ${path}`);
  if (missing.length > 0) return 1;
  console.log(`api routes ok: the document has all ${routes.length}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}

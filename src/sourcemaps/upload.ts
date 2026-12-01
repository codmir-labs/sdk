import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { DEBUG_ID, display, walk } from "./files";

/** The body cap as sent, and the cap once unpacked, as the server holds them. */
export const MAX_GZIP_BYTES = 4 * 1024 * 1024;
export const MAX_RAW_BYTES = 50 * 1024 * 1024;
const TIMEOUT_MS = 60_000;

export interface UploadResult {
  status: "uploaded" | "stored" | "skipped" | "failed" | "would";
  path: string;
  id?: string;
  why?: string;
}

export interface UploadReport {
  results: UploadResult[];
  /** Set when a refusal ended the run early (the token, the project or the storage). */
  stopped?: string;
}

export interface UploadOptions {
  dir: string;
  projectId: string;
  baseUrl: string;
  token: string;
  dryRun?: boolean;
  onResult?: (r: UploadResult) => void;
}

const MB = (n: number): string => `${(n / (1024 * 1024)).toFixed(1)} MiB`;

/** Reads one map and says what to send, or why not. */
function prepare(root: string, file: string): { id: string; body: Buffer } | UploadResult {
  const path = display(root, file);
  const failed = (why: string): UploadResult => ({ status: "failed", path, why });
  if (statSync(file).size > MAX_RAW_BYTES) return failed(`over ${MB(MAX_RAW_BYTES)} unpacked, not sent`);
  const raw = readFileSync(file);
  let map: unknown;
  try {
    map = JSON.parse(raw.toString("utf8"));
  } catch {
    return failed("not valid JSON, not sent");
  }
  if (map === null || typeof map !== "object" || Array.isArray(map)) return failed("not a source map, not sent");
  const m = map as Record<string, unknown>;
  const id = m.debugId;
  if (id === undefined) return { status: "skipped", path, why: "no debugId: run inject first" };
  if (typeof id !== "string" || !DEBUG_ID.test(id)) return { status: "skipped", path, why: "debugId is not a lowercase UUID" };
  if (m.version !== 3 || typeof m.mappings !== "string" || !Array.isArray(m.sources)) return failed("not a version 3 source map, not sent");
  const body = gzipSync(raw);
  if (body.length > MAX_GZIP_BYTES) return failed(`${MB(body.length)} as sent, over the ${MB(MAX_GZIP_BYTES)} cap, not sent`);
  return { id, body };
}

/** Sends every stamped map under `dir`, one at a time. The token goes in one header and nowhere else. */
export async function uploadDir(opts: UploadOptions): Promise<UploadReport> {
  const root = resolve(opts.dir);
  realpathSync(root);
  const report: UploadReport = { results: [] };
  const push = (r: UploadResult): void => {
    report.results.push(r);
    opts.onResult?.(r);
  };

  for (const file of walk(root, (name) => name.endsWith(".map"))) {
    const path = display(root, file);
    let prepared: ReturnType<typeof prepare>;
    try {
      prepared = prepare(root, file);
    } catch (err) {
      push({ status: "failed", path, why: String((err as NodeJS.ErrnoException).code ?? "unreadable") });
      continue;
    }
    if ("status" in prepared) {
      push(prepared);
      continue;
    }
    const { id, body } = prepared;
    if (opts.dryRun) {
      push({ status: "would", path, id, why: `${body.length} bytes gzipped` });
      continue;
    }

    let status: number;
    try {
      const res = await fetch(`${opts.baseUrl}/overseer/projects/${encodeURIComponent(opts.projectId)}/sourcemaps/${id}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${opts.token}`, "Content-Type": "application/gzip" },
        body: new Uint8Array(body),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = res.status;
      await res.body?.cancel().catch(() => undefined);
    } catch (err) {
      const e = err as { name?: string; cause?: { code?: unknown } };
      const why = e.name === "TimeoutError" ? "no answer in 60 s" : `network error${typeof e.cause?.code === "string" ? ` (${e.cause.code})` : ""}`;
      push({ status: "failed", path, id, why });
      continue;
    }

    switch (status) {
      case 201:
        push({ status: "uploaded", path, id });
        break;
      case 200:
        push({ status: "stored", path, id });
        break;
      case 400:
        push({ status: "failed", path, id, why: "the server refused the map as invalid (400)" });
        break;
      case 409:
        push({ status: "failed", path, id, why: "a different map is already stored under this debug id (409)" });
        break;
      case 413:
        push({ status: "failed", path, id, why: "the map is over the server's size cap (413)" });
        break;
      case 401:
        report.stopped = "the token was refused (401)";
        break;
      case 404:
        report.stopped = "not a member of the project, or no such project (404)";
        break;
      case 503:
        report.stopped = "the server has no storage configured (503)";
        break;
      default:
        push({ status: "failed", path, id, why: `unexpected answer (${status})` });
    }
    if (report.stopped) {
      push({ status: "failed", path, id, why: report.stopped });
      break;
    }
  }
  return report;
}

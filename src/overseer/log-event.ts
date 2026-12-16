import { redactSecrets } from "../logs/redact";
import { sanitizeExtra } from "./sanitize-extra";
import { scrubStrings } from "./scrub-text";

/** The levels the server takes for a log line. */
export type LogEventLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
/** What `captureLog` accepts: a log level, or `"warning"` as `captureMessage` spells it (sent as `warn`). */
export type CaptureLogLevel = LogEventLevel | "warning";

export interface CaptureLogOptions {
  /** Default `"info"`. `"warning"` is sent as `"warn"`; any other word is sent as `"info"`. */
  level?: CaptureLogLevel;
  /** Data of the line. Keys that name a secret or a request are dropped, strings are scrubbed of secrets, and the values are cut to the limits of the log schema. */
  attributes?: Record<string, unknown>;
}

/** A log line as it is queued and sent: flat, in the shape the server stores. */
export interface LogEvent {
  type: "log";
  event_id: string;
  timestamp: string;
  level: LogEventLevel;
  body: string;
  attributes?: Record<string, unknown>;
  trace_id?: string;
  span_id?: string;
  service?: string;
  environment: string;
  release: string;
}

/** Characters of a log body the server takes; it refuses a longer one. */
export const MAX_LOG_BODY_CHARS = 32_768;
/** Attributes of one line the server takes. */
export const MAX_LOG_ATTRIBUTES = 64;
/** Characters of an attribute key the server takes. */
export const MAX_LOG_ATTRIBUTE_KEY_CHARS = 128;
/** Characters of one string in `attributes`, at any depth. The schema sets no bound; this is the longest one any other text field of the ingest schemas has. */
export const MAX_LOG_VALUE_CHARS = 1024;
/** Items of one array in `attributes`. */
export const MAX_LOG_ARRAY_ITEMS = 100;
/** Depth of `attributes`, the depth `sanitizeExtra` allows. */
const MAX_LOG_DEPTH = 6;
const CLIP_NOTE = "…[clipped]";

const LEVELS: ReadonlySet<string> = new Set(["trace", "debug", "info", "warn", "error", "fatal"]);

/** The level the server takes for `level`: `warning` is `warn`, a word it does not know is `info`. */
export function logLevelOf(level: unknown): LogEventLevel {
  if (level === "warning") return "warn";
  return typeof level === "string" && LEVELS.has(level) ? (level as LogEventLevel) : "info";
}

/** `text` cut so that it, with a visible note, is at most `limit` characters; a string within the limit is returned as it is. Never leaves half a surrogate pair. */
export function clipLogText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit - CLIP_NOTE.length;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end) + CLIP_NOTE;
}

/** A key cut to the limit, with no note (a note would make two keys look alike), never in the middle of a surrogate pair. */
function clipKey(key: string): string {
  if (key.length <= MAX_LOG_ATTRIBUTE_KEY_CHARS) return key;
  let end = MAX_LOG_ATTRIBUTE_KEY_CHARS;
  const last = key.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return key.slice(0, end);
}

/** One scrubbed value cut to the limits, or `undefined` when it has no JSON form. */
function limitValue(value: unknown, depth: number): unknown {
  switch (typeof value) {
    case "string":
      return clipLogText(value, MAX_LOG_VALUE_CHARS);
    case "bigint":
      return clipLogText(value.toString(), MAX_LOG_VALUE_CHARS);
    case "undefined":
    case "function":
    case "symbol":
      return undefined;
    case "object": {
      if (value === null) return null;
      if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
      if (depth >= MAX_LOG_DEPTH) return "[Truncated]";
      if (Array.isArray(value)) {
        const out: unknown[] = [];
        for (const item of value.slice(0, MAX_LOG_ARRAY_ITEMS)) out.push(limitValue(item, depth + 1) ?? null);
        return out;
      }
      return limitEntries(value as Record<string, unknown>, depth + 1);
    }
    default:
      return value;
  }
}

function limitEntries(source: Record<string, unknown>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let kept = 0;
  for (const [rawKey, raw] of Object.entries(source)) {
    if (kept >= MAX_LOG_ATTRIBUTES) break;
    if (rawKey === "" || rawKey === "__proto__") continue;
    const value = limitValue(raw, depth);
    if (value === undefined) continue;
    const key = clipKey(rawKey);
    if (!(key in out)) kept++;
    out[key] = value;
  }
  return out;
}

/**
 * The attributes of a log line: keys that name a secret or a request are dropped, every string loses the secrets
 * {@link redactSecrets} finds, and only then is each value cut to the limits (so a cut never splits a secret the scrub
 * would have masked). The caller's object is not changed. An empty result is `undefined`.
 */
export function logAttributes(attributes: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!attributes || typeof attributes !== "object" || Array.isArray(attributes)) return undefined;
  const scrubbed = scrubStrings(sanitizeExtra(attributes));
  const out = limitEntries(scrubbed, 1);
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The body of a log line: scrubbed of secrets first, then cut to the limit. */
export function logBody(message: unknown): string {
  return clipLogText(redactSecrets(String(message)), MAX_LOG_BODY_CHARS);
}

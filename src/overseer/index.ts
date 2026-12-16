/**
 * @codmir/sdk/overseer - Error Tracking & Session Replay
 *
 * API for error tracking, session replay,
 * and performance monitoring.
 *
 * @example
 * ```typescript
 * import { init, captureException } from '@codmir/sdk/overseer';
 *
 * init({
 *   clientKey: process.env.CODMIR_CLIENT_KEY,
 *   environment: 'production',
 * });
 *
 * try {
 *   riskyOperation();
 * } catch (error) {
 *   captureException(error);
 * }
 * ```
 */

import { generateId } from "../id";
import { ingestUrl } from "../endpoints";
import type { TransactionEvent } from "../tracing/types";
import { SDK_INFO } from "../version";
import { PatchRuntime, type SelfHealingConfig } from "./patch-runtime";
import { getRequestScope, retireOpenedScopes, scopeForWrite } from "./request-scope";
import { getActiveSpan } from "../tracing/context";
import { sanitizeExtra } from "./sanitize-extra";
import { redactSecrets } from "../logs/redact";
import { debugMetaFor } from "./debug-ids";
import { scrubEvent, scrubTags } from "./scrub-text";
import { logAttributes, logBody, logLevelOf, type CaptureLogLevel, type CaptureLogOptions, type LogEvent, type LogEventLevel } from "./log-event";
import { readHint } from "./capture-hint";
import { readCaptureContext, type CaptureContext } from "./capture-context";
import { normalizeThrown, syntheticStack, type Caller } from "./thrown-value";
import { browserRequest, envContexts } from "./runtime-context";
import { addSourceContext } from "./source-context";
import { callerOrigin, normalizeOrigins, parseStackTrace } from "./stack";
import { collectCauses } from "./causes";
import { NoiseFilter, type NoiseCandidate } from "./noise-filter";
import { installProcessErrors } from "./process-errors";
import { userForWire } from "./user-pii";
import { claimKeepalive, KEEPALIVE_MAX_BYTES, onHideFlush } from "./keepalive";
import { setAppRoot } from "./frame-file";
import { detectEnvironment, detectRelease, noteEnvironment } from "./detect";
import { stopPageErrors } from "./page-flags";
import {
  DEFAULT_DSN,
  MAX_BATCH_BYTES,
  MAX_BATCH_EVENTS,
  MAX_QUEUE_BYTES,
  MAX_QUEUED_TRANSACTIONS,
  MAX_QUEUED_LOGS,
  MAX_QUEUE_SIZE,
  buildBody,
  fitEventToBytes,
  isRetryableStatus,
  requestTimeoutMs,
  readDroppedEvents,
  retryDelayMs,
  MAX_SERVER_ERROR_ATTEMPTS,
  MAX_EVENT_AGE_MS,
  sdkFingerprint,
  resolveFingerprint,
  utf8Bytes,
  withoutOldestBreadcrumbs,
  wireEventBytes,
  RETRY_AFTER_MAX_MS,
  type WireSourceEvent,
} from "./transport";

// =============================================================================
// Types
// =============================================================================

/** What `tracesSampler` is asked about a trace root: only what the path that starts the root has. */
export interface TracesSamplerContext {
  /** The root's name, such as `GET /users/:id` or a page path. */
  name: string;
  /** The root's op, such as `http.server`, `pageload` or `navigation`. */
  op: string;
  /** The incoming `traceparent`'s sampled flag, or `undefined` when the root continues no trace. */
  parentSampled?: boolean;
  /**
   * The request a server integration is serving. From Express, `url` is origin (from `Host` and `X-Forwarded-Proto`) plus path.
   * From Next.js, Hono and Remix it is the request's own `url` as the runtime gives it (absolute, on the host the runtime sees),
   * cut at the first `?` or `#`. Neither carries a query string or fragment.
   */
  request?: { method: string; url: string };
}

export interface OverseerConfig {
  /** Data Source Name - your Codmir project endpoint (optional if clientKey is set) */
  dsn?: string;
  /** Client key for authenticating with Codmir (preferred over dsn) */
  clientKey?: string;
  /** Alias of `clientKey`, the name `@codmir/overseer` used; the Settings > Integrations > Codmir SDK snippet uses it. `clientKey` wins if both are set. */
  apiKey?: string;
  /** @deprecated Use clientKey instead */
  overseerKey?: string;
  /** Environment (production, staging, development) */
  environment?: string;
  /** Release version */
  release?: string;
  /**
   * Distribution of the release, such as a build number or a bundle id. Bundled apps (React Native, for one) use it to
   * tell builds of one release apart and to match source maps. Sent as the event's `dist` beside `release`; longer than
   * 64 characters is cut to 64.
   */
  dist?: string;
  /** Enable/disable SDK */
  enabled?: boolean;
  /** Enable debug logging */
  debug?: boolean;
  /**
   * Sample rate for errors (0-1). Also the rate for messages, unless `messageSampleRate` is set.
   */
  sampleRate?: number;
  /**
   * Sample rate for message events (0-1): `captureMessage` and the browser's `captureConsoleErrors` for a call with no Error argument (one with an Error is an error event, sampled by `sampleRate`). When set, it
   * replaces `sampleRate` for messages and errors keep `sampleRate`; unset, messages follow `sampleRate`.
   *
   * @example
   * ```typescript
   * import { init } from "@codmir/sdk";
   *
   * // Keep every error, and one message in ten.
   * init({
   *   clientKey: process.env.CODMIR_CLIENT_KEY,
   *   sampleRate: 1,
   *   messageSampleRate: 0.1,
   * });
   * ```
   */
  messageSampleRate?: number;
  /**
   * Sample rate for traces/performance (0-1). Default 0: no transactions are sent. The decision is made once
   * per trace at its root and inherited downstream through the `traceparent` sampled flag.
   */
  tracesSampleRate?: number;
  /**
   * Decides every trace root, and wins over `tracesSampleRate`. It gets the root's `name` and `op`, `parentSampled`
   * (the incoming `traceparent`'s flag, `undefined` when there is none) and, for a server integration, the
   * `request`. Return a probability from 0 to 1 (NaN, a negative number or a non-number counts as 0; above 1 counts
   * as 1) or a boolean. Return `parentSampled` to follow the caller. A sampler that throws counts as 0 for that root
   * and is reported once with `debug` on. It is called once per trace, never for a child span, and its answer
   * travels downstream in the `traceparent` sampled flag. Browser tracing turns on when it is set.
   *
   * @example
   * ```typescript
   * import { init } from "@codmir/sdk";
   *
   * init({
   *   clientKey: process.env.CODMIR_CLIENT_KEY,
   *   tracesSampler: ({ name, parentSampled }) => {
   *     if (name.includes("/health")) return 0;
   *     if (name.includes("/checkout")) return 1;
   *     return parentSampled ?? 0.1;
   *   },
   * });
   * ```
   */
  tracesSampler?: (context: TracesSamplerContext) => number | boolean;
  /**
   * Outgoing URLs that get a `traceparent` header, besides same-origin ones. A string matches when the full URL
   * contains it, a RegExp when it tests true against the full URL. The Codmir ingest URL never gets one.
   */
  tracePropagationTargets?: Array<string | RegExp>;
  /** Sample rate for session replay (0-1) */
  replaysSessionSampleRate?: number;
  /** Sample rate for replay on error (0-1) */
  replaysOnErrorSampleRate?: number;
  /** Service name sent in the ingest envelope (max 64 chars). */
  service?: string;
  /**
   * Hook to modify/filter events before sending. It gets copies of the event's `user`, breadcrumbs and `contexts`, so
   * editing them never reaches the app's own objects. `null` drops the event; a throw, or a result that is not an
   * event, drops it too and reports `before_send` to `onDropped`. A hook that returns a Promise is awaited, and
   * `flush()` waits for it. The second argument, `hint`, holds the value `captureException` was given and the default
   * group key; `event.fingerprint` stays unset unless something set it, and a `"{{ default }}"` element in it stands for that key.
   */
  beforeSend?: (event: OverseerEvent, hint: BeforeSendHint) => OverseerEvent | null | PromiseLike<OverseerEvent | null>;
  /**
   * Hook to rename, edit or drop a transaction before it is queued. `beforeSend` never sees transactions; this is their
   * hook. It gets a copy of the whole transaction (name, tags, measurements and each span with its `data`), with
   * secrets in the name already masked, so editing it never reaches the app's objects. Return it, changed if you like,
   * or `null` to drop it. As with `beforeSend`, a throw, a rejected Promise or a result that is not a transaction
   * drops it and reports `before_send` to `onDropped`; a Promise is awaited and `flush()` waits for it. It is not
   * called for errors or messages.
   */
  beforeSendTransaction?: (transaction: TransactionEvent) => TransactionEvent | null | PromiseLike<TransactionEvent | null>;
  /**
   * Errors and messages that are never sent. A string matches as a substring, a RegExp when it tests true. An error is
   * matched on both `<type>: <message>` and its bare message, a message event on its text. The browser's cross-origin
   * `Script error.` and any message that starts with `ResizeObserver loop` are always ignored too (see
   * `defaultIgnoreErrors`). An ignored event is not sampled, rate limited or passed to `beforeSend`: `onDropped` hears
   * it as `filtered`, and `debug` logs the option.
   */
  ignoreErrors?: Array<string | RegExp>;
  /** `false` turns off the built-in `ignoreErrors` entries (`Script error.` and `ResizeObserver loop…`). @default true */
  defaultIgnoreErrors?: boolean;
  /**
   * Drops an error thrown in a script whose URL matches (a string as a substring, a RegExp tested). The URL is the file
   * of the innermost stack frame, else the event's own file name; an event with neither is never dropped by it.
   * Reported to `onDropped` as `filtered`.
   */
  denyUrls?: Array<string | RegExp>;
  /**
   * Drops an error that has a URL (see `denyUrls`) when none of these matches it. An event with no URL, and a message
   * event, is kept. Reported to `onDropped` as `filtered`.
   */
  allowUrls?: Array<string | RegExp>;
  /**
   * How many breadcrumbs an event keeps, the client's and the request's alike: 0 to 100, default 20. A number outside
   * the range is clamped (a fraction is rounded down); a value that is not a number is ignored and the default is used.
   * @default 20
   */
  maxBreadcrumbs?: number;
  /**
   * Called with every breadcrumb before it is kept, automatic or added by `addBreadcrumb`, with the `hint` that
   * `addBreadcrumb` was given. Return the breadcrumb (changed, if you like), or `null`, or nothing, to drop it. A throw, or a
   * result that is not a breadcrumb object, drops the breadcrumb and never reaches your app, as with `beforeSend`;
   * `debug` logs it. It is synchronous: a Promise is not a breadcrumb.
   */
  beforeBreadcrumb?: (breadcrumb: Breadcrumb, hint?: Record<string, unknown>) => Breadcrumb | null;
  /**
   * Called when the server did not take events: a batch it refused (`status` 401 for a wrong key, say), or events it
   * dropped out of a batch it answered 200 to (`reason`, such as `payment_required`), or that the client gave up on
   * (`status` 0: an error or message matched `ignoreErrors`, `denyUrls` or `allowUrls`, reason `filtered`, the queue was full, the client was closed before the last try went through, `beforeSend` or `beforeSendTransaction` threw, or `rateLimit` held the event back, reason `rate_limited`, or an event could not be written as JSON, reason `unserializable`, or an event was still unsent after 24 hours, reason `expired`, or the client has no `clientKey` and no `dsn`, so no event can be sent, reason `not_configured`, or the `dsn` option is not an `http:` or `https:` URL, so nothing is sent, reason `invalid_dsn`), or an event the server kept answering with a 5xx while it took other requests, alone in its batch (its `status`, reason `retry_exhausted`; an outage drops nothing). They are not sent again.
   * `eventIds` are the ids `captureEvent` returned for those events (a transaction's `event_id` too), when they are known.
   */
  onDropped?: (dropped: { events: number; status: number; reason?: string; eventIds?: string[] }) => void;
  /**
   * How many `error` and `message` events leave per rolling minute: `perGroupPerMinute` (default 10) for one group,
   * the event's own `fingerprint` or else the default one, and `perMinute` (default 100) for the whole client.
   * The rest are not sent and `onDropped` hears them as `rate_limited`, at most once a second. Transactions are never
   * counted. `false` turns the limit off.
   */
  rateLimit?: { perGroupPerMinute?: number; perMinute?: number } | false;
  /**
   * Send the whole user object, and Express's client IP, with every error and message event. Default `false`: an event
   * carries only the user's `id` and `username` (and the `email` when there is no `id`, so that user is still counted),
   * and Express adds no `clientIp`. On, every key of the user is sent except one that names a secret (a password, token
   * or key). `beforeSend` sees what will be sent.
   * @default false
   */
  sendDefaultPii?: boolean;
  /**
   * Origins (`"https://static.example.com"`) whose scripts are your app's code, for a page whose bundle is served from
   * somewhere other than the page's own origin. In a browser a frame counts as app code (`in_app`, the fingerprint and
   * the culprit) only on the page's origin, the origin of the code that called `init()` or one of these; a tag
   * manager's or an extension's frames never do. It does nothing in Node or React Native.
   * @default []
   */
  inAppOrigins?: string[];
  /** Initial user context */
  initialUser?: UserContext;
  /** Initial tags */
  initialTags?: Record<string, string>;
  /** Self-healing patch runtime configuration */
  selfHealing?: SelfHealingConfig;
  /**
   * Node only: send the source lines around the first three in-app frames of an error (5 before, 5 after, each cut to
   * 240 characters; files over 1 MB are skipped). Default true in Node; the browser never sends source lines.
   */
  includeSourceContext?: boolean;
  /**
   * Node only: capture the errors that end a process, and send what is queued before it ends. An uncaught exception and
   * an unhandled rejection are captured as fatal (mechanism `onuncaughtexception` and `onunhandledrejection`, not
   * handled), the queue is flushed for 2 seconds at most, and the process then ends as it would have: exit code 1 for a
   * crash. SIGTERM and SIGINT flush the queue and, when the app has no listener of its own, end the process by that signal.
   * An app's own `uncaughtException`, `unhandledRejection` or signal listener is left to decide what happens next.
   * `close()` removes the hooks. Default `false` here, `true` in `@codmir/sdk/express`.
   */
  captureProcessErrors?: boolean;
  /**
   * Turns on `captureLog(message, options?)`: each call queues one log line (`type: "log"`) in the same batches, with the
   * same retry and `onDropped`, as errors. Off, `captureLog` does nothing. The log monitor of `@codmir/sdk/logs` is a
   * separate thing and is not affected. Up to 200 log lines wait while the network is down, and they stay queued when
   * the page is hidden.
   * @default false
   */
  sendLogs?: boolean;
}

/** What `beforeSend` gets next to the event. */
export interface BeforeSendHint {
  /** The value passed to `captureException`, as thrown. Absent for messages and for events the SDK builds itself. */
  originalException?: unknown;
  /** The group key the SDK sends when the event names none, so a hook can extend it: `["{{ default }}", tenant]`. */
  defaultFingerprint?: string[];
}

export interface OverseerEvent {
  id: string;
  type: "error" | "message" | "transaction" | "replay";
  timestamp: string;
  level: "fatal" | "error" | "warning" | "info" | "debug";
  message?: string;
  exception?: ExceptionData;
  user?: UserContext;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  breadcrumbs?: Breadcrumb[];
  contexts?: Record<string, unknown>;
  request?: RequestData;
  sdk?: { name: string; version: string };
  environment?: string;
  release?: string;
  /** The distribution of the release, from the `dist` option. */
  dist?: string;
  fingerprint?: string[];
  /**
   * The debug ids of the stamped bundles (`codmir-sourcemaps inject`) that the exception's frames run through, so the
   * server can pick each frame's source map. Added by the SDK before `beforeSend`; absent when no frame is in a stamped file.
   */
  debug_meta?: { images: DebugImage[] };
}

/** A built script and its debug id: `code_file` is the file as the event's frames name it, `debug_id` a lowercase UUID. */
export interface DebugImage {
  type: "sourcemap";
  code_file: string;
  debug_id: string;
}

export interface ExceptionData {
  type: string;
  value: string;
  stacktrace?: StackFrame[];
  mechanism?: { type: string; handled: boolean };
  /**
   * The errors behind this one, breadth first over `cause` and `AggregateError.errors`, at most 10 and 5 deep. Absent
   * when there is nothing to walk.
   */
  causes?: ExceptionCause[];
}

export interface ExceptionCause {
  type: string;
  value: string;
  /** At most 30 frames, never with source context. */
  stacktrace?: StackFrame[];
  /** `"cause"` or `"errors[i]"`. */
  source: string;
  /** Index in `causes` of the error this one hangs from, or -1 for the top exception. */
  parent: number;
}

export interface StackFrame {
  filename?: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
  context_line?: string;
  pre_context?: string[];
  post_context?: string[];
}

export interface UserContext {
  id?: string;
  email?: string;
  username?: string;
  ip_address?: string;
  [key: string]: unknown;
}

export interface Breadcrumb {
  type?: string;
  category?: string;
  message?: string;
  data?: Record<string, unknown>;
  level?: "fatal" | "error" | "warning" | "info" | "debug";
  timestamp?: string;
}

export interface RequestData {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  query_string?: string;
  data?: unknown;
}

/** What the transport queue holds: SDK events, and finished transactions already in their wire shape. */
export type QueuedEvent = OverseerEvent | TransactionEvent | LogEvent;

export type SeverityLevel = "fatal" | "error" | "warning" | "info" | "debug";

export type { CaptureContext, CaptureLogLevel, CaptureLogOptions, LogEvent, LogEventLevel };

/** A capture context's tags, every value a string. */
function stringTags(tags: CaptureContext["tags"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(tags ?? {})) out[key] = String(value);
  return out;
}

/** The event's `fingerprint` field for a capture context's one, or nothing when it is empty. */
function fingerprintOf(fingerprint: string | string[]): { fingerprint?: string[] } {
  const list = typeof fingerprint === "string" ? [fingerprint] : fingerprint;
  return list.length ? { fingerprint: [...list] } : {};
}

/** The active span's trace, sampled or not: what lets the server link an issue to its trace. Nothing outside a span. */
function traceContext(): { trace?: { trace_id: string; span_id: string } } {
  try {
    const span = getActiveSpan();
    return span ? { trace: { trace_id: span.traceId, span_id: span.spanId } } : {};
  } catch {
    // a failing context strategy never breaks error capture
    return {};
  }
}

/** A capture context's contexts, each cleaned like `extra`; the SDK's own `conversation` and `session` are not settable. */
function contextsOf(contexts: CaptureContext["contexts"]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(contexts ?? {})) {
    if (name === "conversation" || name === "session") continue;
    out[name] = sanitizeExtra(value);
  }
  return out;
}

// =============================================================================
// Core Client
// =============================================================================

/** The longest `dist` sent. */
const MAX_DIST = 64;

/** What a bad option value was, for a warning: its type, and the value when it is a number or a short string. */
function describeGiven(value: unknown): string {
  if (typeof value === "number") return `the number ${String(value)}`;
  if (typeof value === "string") return value.length <= 20 ? `the string ${JSON.stringify(value)}` : "a string";
  if (value === null) return "null";
  return `a value of type ${typeof value}`;
}

/**
 * A sample rate option: a finite number from 0 to 1 is used as is, `undefined` is the default, and anything else is the
 * default with one warning. `NaN` (an unset environment variable read with `Number`) and `""` fail every `Math.random() < rate`
 * test, so passing them on would drop every event with no sign of it.
 */
function sampleRateOption<T extends number | undefined>(name: string, value: unknown, fallback: T): number | T {
  if (value === undefined) return fallback;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1) return value;
  console.warn(
    `[Overseer] \`${name}\` must be a number from 0 to 1, but ${describeGiven(value)} was given, so ${fallback === undefined ? "it is ignored" : `${fallback} is used instead`}.`,
  );
  return fallback;
}

/**
 * Why an explicit `dsn` cannot be sent to, or null when it can. It never repeats any part of the DSN: one written without
 * a scheme, such as `name:secret@host/path`, parses with its user name as the scheme, so not even the scheme is shown.
 */
function dsnProblem(dsn: unknown): string | null {
  if (typeof dsn !== "string") return `is ${describeGiven(dsn)}, not a string`;
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    return /^[a-z][a-z\d+.-]*:/i.test(dsn) ? "is not a valid URL" : "has no scheme";
  }
  if (url.protocol === "http:" || url.protocol === "https:") return null;
  return "has a scheme other than `http:` or `https:`";
}

/** The scheme, host and port of a web address, or "" for anything else: what a log may print of a DSN, never its user info, path, query or fragment. */
function dsnOrigin(dsn: string): string {
  try {
    const { protocol, origin } = new URL(dsn);
    return protocol === "http:" || protocol === "https:" ? origin : "";
  } catch {
    return "";
  }
}

type ResolvedConfig = Omit<Required<OverseerConfig>, 'initialUser' | 'ignoreErrors' | 'defaultIgnoreErrors' | 'denyUrls' | 'allowUrls' | 'maxBreadcrumbs' | 'beforeBreadcrumb' | 'beforeSendTransaction' | 'sendDefaultPii' | 'sendLogs' | 'selfHealing' | 'apiKey' | 'includeSourceContext' | 'inAppOrigins' | 'captureProcessErrors' | 'onDropped' | 'rateLimit' | 'dist' | 'tracesSampler' | 'messageSampleRate'> & {
  initialUser?: UserContext;
  sendDefaultPii: boolean;
  sendLogs: boolean;
  onDropped?: OverseerConfig["onDropped"];
  tracesSampler?: OverseerConfig["tracesSampler"];
  messageSampleRate?: number;
  dist?: string;
  maxBreadcrumbs: number;
  beforeBreadcrumb?: OverseerConfig["beforeBreadcrumb"];
  beforeSendTransaction?: OverseerConfig["beforeSendTransaction"];
  selfHealing?: SelfHealingConfig;
  includeSourceContext: boolean;
  inAppOrigins: string[];
  tracePropagationTargets: Array<string | RegExp>;
  clientKey: string;
};

/** What `@codmir/sdk/replay`'s `startReplay()` registers so errors link to the replay that recorded them. */
export interface ReplayHook {
  /** The id of the replay recording now, or null. */
  getReplayId(): string | null;
  /** Called with the id of every error event captured while the hook is set. */
  onError(eventId: string): void;
  /**
   * Called when feedback goes out. Returns the id of a replay that uploads, which the feedback may name, or null. In
   * on-error mode it uploads the buffer first, as an error would.
   */
  onFeedback(): string | null;
  /**
   * The id of the replay now recording only when it uploads on its own (session mode, or the window after an error), else
   * null; in on-error mode the buffer goes up only when an error marks it, so a message must not name it. Messages link
   * with this; a hook without it leaves messages unlinked.
   */
  getUploadingReplayId?(): string | null;
}

/** What `@codmir/sdk/feedback` reads from the client. Not part of the stable API. */
export interface FeedbackContext {
  enabled: boolean;
  dsn: string;
  key: string;
  environment: string;
  release: string;
  userId: unknown;
  /** The replay the feedback names, or null: called only when the feedback takes the SDK's own, since in on-error mode it uploads the buffer. */
  replayId: () => string | null;
  /** The last error event that was really queued: not one sampled out, dropped by `beforeSend` or captured while disabled. */
  lastError: { id: string; at: number } | null;
  breadcrumbs: readonly Breadcrumb[];
  tracePropagationTargets: Array<string | RegExp>;
}

/** Breadcrumbs kept, process-wide and per request. */
// The server keeps an error's last 20 breadcrumbs by default; `maxBreadcrumbs` changes it, up to 100.
const DEFAULT_MAX_BREADCRUMBS = 20;
const LIMIT_MAX_BREADCRUMBS = 100;

/** `maxBreadcrumbs` as it is used: a number clamped to 0-100 (a fraction rounded down), else the default. */
function breadcrumbLimit(value: unknown): number {
  if (typeof value !== "number" || Number.isNaN(value)) return DEFAULT_MAX_BREADCRUMBS;
  return Math.min(LIMIT_MAX_BREADCRUMBS, Math.max(0, Math.floor(value)));
}

/** The newest `max` of a list; `slice(-0)` would keep all of it. */
const newest = <T>(list: T[], max: number): T[] => (max <= 0 ? [] : list.slice(-max));
const RATE_WINDOW_MS = 60_000;
const DEFAULT_PER_GROUP_PER_MINUTE = 10;
const DEFAULT_PER_MINUTE = 100;
/** Dropped ids kept for one `onDropped` call; the count stays exact. */
const MAX_REPORTED_IDS = 1000;
/** Above this many groups, groups with no event in the last minute are forgotten. */
const MAX_TRACKED_GROUPS = 1000;

/** True when this runtime's `fetch` takes `signal`. One from another realm (jsdom's, beside Node's fetch) makes it throw. */
function signalAccepted(signal: AbortSignal): boolean {
  if (typeof Request !== "function") return false;
  try {
    return !!new Request("http://localhost/", { signal });
  } catch {
    return false;
  }
}

/** A batch kept whole for its next try: the same events in the same order, so its ids, and the server's key for it, stay the same. */
interface PendingBatch {
  events: QueuedEvent[];
  /** Answers of 5xx this batch has had; a half of a split starts at 0. */
  failures: number;
  /** Status of the last 5xx. */
  status: number;
  /** How many 2xx answers the client had had when this batch last got a 5xx: a 2xx since then is evidence that the server takes other requests. */
  okAtFail: number;
  /** Set aside after {@link MAX_SERVER_ERROR_ATTEMPTS} answers of 5xx with no 2xx to anything else in between: sent again only when nothing else waits. */
  deferred: boolean;
}

type SendOutcome =
  | { kind: "ok" }
  | { kind: "drop" }
  | { kind: "not_configured" }
  | { kind: "too_large" }
  | { kind: "retry"; retryAfterMs?: number; serverStatus?: number };

/** What marks a value in the registry slot as one of this SDK's clients. A symbol, so a copy of the SDK recognises another's. */
const CLIENT_MARKER = Symbol.for("codmir.overseer.client.marker");

class OverseerClient {
  readonly [CLIENT_MARKER] = true;
  private lastError: { id: string; at: number } | null = null;
  private config: ResolvedConfig;
  private noise: NoiseFilter;
  // True when an explicit `dsn` cannot be sent to: every event is reported to `onDropped` as `invalid_dsn`, none is queued.
  private dsnInvalid = false;
  private samplerFailureLogged = false;
  private replayHook: ReplayHook | null = null;
  private user: UserContext | null = null;
  private tags: Record<string, string> = {};
  private fingerprint: string[] | undefined;
  private extras: Record<string, unknown> = {};
  private breadcrumbs: Breadcrumb[] = [];
  private eventQueue: QueuedEvent[] = [];
  /** Above 0 while the app's `onDropped` hook runs. */
  private inDroppedHook = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  // Bytes queued since the last send started: a full batch leaves at once.
  private queuedBytes = 0;
  private rateLimits: { perGroup: number; perMinute: number } | null;
  // Times (ms) of the events let through in the last minute, per group and in all.
  private groupSent = new Map<string, number[]>();
  private allSent: number[] = [];
  private rateDropped: { events: number; ids: string[] } | null = null;
  private rateDroppedTimer: ReturnType<typeof setTimeout> | null = null;
  private isInitialized = false;
  private conversationId: string | null = null;
  private sessionId: string | null = null;
  private patchRuntime: PatchRuntime | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Until when the server asked to be left alone (`Retry-After`); `flush()` and a page hide send nothing before then. */
  private serverWaitUntil = 0;
  private retryAttempt = 0;
  // Answers of 2xx this client has had, to any request. A 5xx counts against a batch only while this goes up.
  private okSeq = 0;
  // Batches that failed with an answer a retry could cure. Each is resent as it is, ahead of anything in `eventQueue`.
  private pendingBatches: PendingBatch[] = [];
  // When each queued event was queued, for the 24 hour limit; it follows an event that is cut down to fit.
  private queuedAt = new WeakMap<object, number>();
  // Wire bytes of each queued event, measured once when it is queued so that trimming never serializes again.
  private eventBytes = new WeakMap<object, number>();
  // Once closed, the client never schedules a retry.
  private closed = false;
  private flushing: Promise<boolean> | null = null;
  // True while `flushing` can still pick up events that are queued now.
  private flushOpen = false;
  // `beforeSend` hooks that returned a Promise and have not settled; `flush()` waits for them.
  private pendingHooks = new Set<Promise<void>>();
  // Registered with the keepalive budget so the replay's hide handling runs it first, whichever listener fires first.
  private unregisterHideFlush: (() => void) | null = null;
  private onPageHide = (): void => this.flushOnHide();
  private onVisibilityChange = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") this.flushOnHide();
  };

  constructor(config: OverseerConfig = {}) {
    const resolvedKey = config.clientKey || config.apiKey || config.overseerKey || "";
    // Always Codmir's own endpoint; an explicit `dsn` wins. Never the page's origin.
    const defaultIngestUrl = DEFAULT_DSN;

    noteEnvironment(this, config.environment || detectEnvironment());
    this.config = {
      service: config.service || "",
      dsn: config.dsn || (resolvedKey ? defaultIngestUrl : ""),
      clientKey: resolvedKey,
      overseerKey: resolvedKey,
      environment: config.environment || detectEnvironment() || "development",
      release: config.release || detectRelease() || "unknown",
      dist: typeof config.dist === "string" && config.dist ? config.dist.slice(0, MAX_DIST) : undefined,
      enabled: config.enabled ?? true,
      debug: config.debug ?? false,
      sampleRate: sampleRateOption("sampleRate", config.sampleRate, 1),
      tracesSampleRate: sampleRateOption("tracesSampleRate", config.tracesSampleRate, 0),
      tracesSampler: typeof config.tracesSampler === "function" ? config.tracesSampler : undefined,
      messageSampleRate: sampleRateOption("messageSampleRate", config.messageSampleRate, undefined),
      tracePropagationTargets: config.tracePropagationTargets ?? [],
      replaysSessionSampleRate: sampleRateOption("replaysSessionSampleRate", config.replaysSessionSampleRate, 0),
      replaysOnErrorSampleRate: sampleRateOption("replaysOnErrorSampleRate", config.replaysOnErrorSampleRate, 1),
      beforeSend: config.beforeSend || ((e) => e),
      onDropped: config.onDropped,
      maxBreadcrumbs: breadcrumbLimit(config.maxBreadcrumbs),
      beforeBreadcrumb: typeof config.beforeBreadcrumb === "function" ? config.beforeBreadcrumb : undefined,
      beforeSendTransaction: typeof config.beforeSendTransaction === "function" ? config.beforeSendTransaction : undefined,
      initialUser: config.initialUser,
      sendDefaultPii: config.sendDefaultPii === true,
      sendLogs: config.sendLogs === true,
      initialTags: config.initialTags || {},
      selfHealing: config.selfHealing,
      includeSourceContext: config.includeSourceContext ?? true,
      inAppOrigins: normalizeOrigins(config.inAppOrigins),
    };

    this.noise = new NoiseFilter(config);

    const limit = config.rateLimit;
    const count = (n: unknown, fallback: number): number => (typeof n === "number" && n >= 0 ? n : fallback);
    this.rateLimits =
      limit === false
        ? null
        : {
            perGroup: count(limit?.perGroupPerMinute, DEFAULT_PER_GROUP_PER_MINUTE),
            perMinute: count(limit?.perMinute, DEFAULT_PER_MINUTE),
          };

    // The usual first mistake: `clientKey: process.env.CODMIR_CLIENT_KEY` with the variable unset or not exposed to the bundle.
    if (this.config.enabled && !this.config.dsn) {
      console.warn(
        "[Overseer] No `clientKey` (and no `dsn`) is set, so no event will be sent. Pass `clientKey`, and check that the environment variable it reads is set, and exposed to the browser bundle if this runs there. Events are reported to `onDropped` as `not_configured`.",
      );
    }

    // An explicit `dsn` without a scheme fails to parse inside `fetch`, which reads as a network error and is retried forever.
    if (config.dsn) {
      const problem = dsnProblem(config.dsn);
      if (problem) {
        this.dsnInvalid = true;
        console.warn(
          `[Overseer] The \`dsn\` option ${problem}; it must be an \`http:\` or \`https:\` URL, so no event will be sent. Events are reported to \`onDropped\` as \`invalid_dsn\`.`,
        );
      }
    }

    if (this.config.initialUser) {
      this.user = this.config.initialUser;
    }
    if (this.config.initialTags) {
      this.tags = { ...this.config.initialTags };
    }
  }

  init(): void {
    if (this.isInitialized) return;
    this.isInitialized = true;

    // The page origin of the code that called `init()`: its frames are the app's even when the bundle sits on a CDN.
    const caller = callerOrigin(new Error().stack);
    if (caller && !this.config.inAppOrigins.includes(caller)) this.config.inAppOrigins.push(caller);
    // The app root a Node frame's path is made relative to in the group key.
    if (typeof process !== "undefined" && typeof process.cwd === "function") {
      try {
        setAppRoot(process.cwd());
      } catch {
        // a deleted working directory: no root
      }
    }

    if (this.config.debug && this.config.release === "unknown") {
      console.log(
        "[Overseer] No release: set the `release` option or the CODMIR_RELEASE environment variable, or events are sent with the release `unknown`.",
      );
    }

    if (this.config.debug) {
      console.log("[Overseer] Initialized", {
        dsn: this.dsnInvalid ? "invalid" : dsnOrigin(this.config.dsn),
        environment: this.config.environment,
      });
    }

    // A disabled client captures nothing, so it adds no page listener and fetches and applies no patch.
    if (!this.config.enabled) return;

    this.unregisterHideFlush?.();
    this.unregisterHideFlush = onHideFlush(() => this.flushOnHide());
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("pagehide", this.onPageHide);
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    }

    if (this.config.selfHealing?.enabled && this.config.dsn && !this.dsnInvalid) {
      this.patchRuntime = new PatchRuntime({
        dsn: this.config.dsn,
        environment: this.config.environment,
        overseerKey: this.config.overseerKey,
        config: this.config.selfHealing,
      });
      this.patchRuntime.start();
    }
  }

  captureException(error: Error | unknown, context?: CaptureContext | Record<string, unknown>): string {
    return this.captureFrom(error, context, this.captureException);
  }

  /**
   * `captureException` for a `caller` that is the function the app called (this method, or the module's own
   * `captureException`): a stack made up for a thrown value that is not an error starts at that function's caller.
   * Not part of the stable API.
   */
  captureFrom(error: Error | unknown, context: CaptureContext | Record<string, unknown> | undefined, caller: Caller): string {
    if (!this.config.enabled) return "";

    const eventId = generateId();
    // Set by an integration only (a symbol key): a caller's own `handled` or `mechanism` is plain data in `extra`.
    const hint = readHint(context);
    // A capture context sets fields of the event; any other object is `extra` as a whole.
    const fields = readCaptureContext(context);
    const err = normalizeThrown(error);
    // Kept in this function (not in a helper): the stack of an error made up for the value starts at the app's call.
    // An integration (it passes a hint) calls from inside the SDK, so a stack made here would start in SDK code: it gets none, or the one frame it names.
    const stack = err.stack ?? (hint && !hint.frames ? undefined : syntheticStack(err.name, err.message, caller, hint?.frames));

    // Before sampling, the rate limit and `beforeSend`: an ignored event is never counted by any of them.
    const own = fields ? fields.extra : context;
    const file = (own as { filename?: unknown } | undefined)?.filename;
    if (this.dropAsNoise(eventId, { texts: [`${err.name}: ${err.message}`, err.message], message: err.message, stack, file: typeof file === "string" ? file : undefined })) return eventId;
    if (!this.shouldSample(this.config.sampleRate)) return "";

    const causes = collectCauses(error, this.config.inAppOrigins);
    const conversationId = this.getConversationId();
    const sessionId = this.getSessionId();

    const event: OverseerEvent = {
      id: eventId,
      type: "error",
      timestamp: new Date().toISOString(),
      level: fields?.level ?? hint?.level ?? "error",
      message: err.message,
      exception: {
        type: err.name,
        value: err.message,
        stacktrace: this.stackFor(stack),
        mechanism: hint?.mechanism ?? { type: "generic", handled: true },
        ...(causes ? { causes } : {}),
      },
      user: fields?.user ? { ...this.userOf(), ...fields.user } : this.userOf() || undefined,
      tags: { ...this.tagsOf(), ...stringTags(fields?.tags) },
      extra: {
        // No request, headers, cookies, query, params or body, whatever the caller passed. What `setExtra` set comes first, so the call's own `extra` wins.
        ...sanitizeExtra(this.extrasOf()),
        ...(err.thrown === undefined ? {} : sanitizeExtra({ thrown: err.thrown })),
        ...sanitizeExtra(fields ? fields.extra : context),
        conversationId,
        sessionId,
      },
      breadcrumbs: this.breadcrumbsOf(),
      environment: this.config.environment,
      release: this.config.release,
      ...(this.config.dist ? { dist: this.config.dist } : {}),
      sdk: { ...SDK_INFO },
      ...this.requestOf(),
      ...this.fingerprintOf(fields?.fingerprint),
      contexts: {
        ...envContexts(),
        ...traceContext(),
        ...contextsOf(fields?.contexts),
        conversation: conversationId ? { id: conversationId } : undefined,
        session: sessionId ? { id: sessionId } : undefined,
      },
    };

    this.linkReplay(event);
    this.sendEvent(event, true, { originalException: error });
    return eventId;
  }

  captureMessage(message: string, level: SeverityLevel = "info"): string {
    if (!this.config.enabled) return "";

    const eventId = generateId();
    if (this.dropAsNoise(eventId, { texts: [message], message })) return eventId;
    if (!this.shouldSample(this.messageRate())) return "";

    const event: OverseerEvent = {
      id: eventId,
      type: "message",
      timestamp: new Date().toISOString(),
      level,
      message,
      user: this.userOf() || undefined,
      tags: this.tagsOf(),
      ...this.messageExtra(),
      breadcrumbs: this.breadcrumbsOf(),
      environment: this.config.environment,
      release: this.config.release,
      ...(this.config.dist ? { dist: this.config.dist } : {}),
      sdk: { ...SDK_INFO },
      ...this.requestOf(),
    };

    this.linkUploadingReplay(event);
    this.sendEvent(event);
    return eventId;
  }

  /**
   * Queues one log line (`type: "log"`) when `sendLogs` is on, on the same transport, queue, retry and batches as errors.
   * Not `beforeSend`, `sampleRate`, `rateLimit` or the noise filters: the line is scrubbed of secrets, cut to the limits of the
   * log schema and queued, as a transaction is. Returns the event id, or "" when nothing was queued. Never throws.
   */
  captureLog(message: string, options?: CaptureLogOptions): string {
    try {
      // A log the SDK drops calls `onDropped`; a hook that logged would queue a line that drops the next oldest, and so on without end.
      if (!this.config.sendLogs || !this.config.enabled || this.closed || this.inDroppedHook > 0) return "";
      const eventId = generateId();
      let attributes: Record<string, unknown> | undefined;
      try {
        attributes = logAttributes(options?.attributes);
      } catch {
        // attributes that cannot be read (a throwing getter) are left out; the line still goes
      }
      const { trace } = traceContext();
      const tracePair =
        trace && /^[0-9a-f]{32}$/.test(trace.trace_id) && /^[0-9a-f]{16}$/.test(trace.span_id) && !/^0+$/.test(trace.trace_id) && !/^0+$/.test(trace.span_id) ? trace : undefined;
      const line: LogEvent = {
        type: "log",
        event_id: eventId,
        timestamp: new Date().toISOString(),
        level: logLevelOf(options?.level),
        body: logBody(message),
        ...(attributes ? { attributes } : {}),
        ...(tracePair ? { trace_id: tracePair.trace_id, span_id: tracePair.span_id } : {}),
        ...(this.config.service ? { service: this.config.service.slice(0, 64) } : {}),
        environment: this.config.environment.slice(0, 32),
        release: this.config.release.slice(0, 64),
      };
      this.enqueue(line);
      return eventId;
    } catch {
      return "";
    }
  }

  /**
   * Queues an event another part of the SDK built (the log monitor's findings), on the same transport as errors:
   * batching, retry and `beforeSend` apply, `sampleRate` does not. Returns the event id, or "" when the SDK is off.
   */
  captureEvent(event: OverseerEvent): string {
    if (!this.config.enabled) return "";
    if (this.dropEventAsNoise(event)) return event.id;
    this.sendEvent({ ...event, environment: event.environment ?? this.config.environment });
    return event.id;
  }

  /** True when `ignoreErrors`, `denyUrls` or `allowUrls` drops the event: it is reported to `onDropped` as `filtered`, with the option in the debug log. */
  private dropAsNoise(id: string, candidate: NoiseCandidate): boolean {
    const option = this.noise.check(candidate);
    if (!option) return false;
    this.log(`${option} dropped an event: ${candidate.message}`);
    this.tellDropped(1, 0, "filtered", [{ id }]);
    return true;
  }

  /** `dropAsNoise` for an event another part of the SDK built; only an error and a message event are filtered. */
  private dropEventAsNoise(event: OverseerEvent): boolean {
    if (event.type === "message") {
      const text = event.message ?? "";
      return this.dropAsNoise(event.id, { texts: [text], message: text });
    }
    if (event.type !== "error" || !event.exception) return false;
    const { stacktrace } = event.exception;
    const type = event.exception.type ?? "Error";
    const value = event.exception.value ?? event.message ?? "";
    const file = stacktrace?.find((f) => f.filename)?.filename ?? event.extra?.filename;
    return this.dropAsNoise(event.id, { texts: [`${type}: ${value}`, value], message: value, ...(typeof file === "string" ? { file } : {}) });
  }

  /** Set by `startReplay()` in `@codmir/sdk/replay`; null unlinks. Not part of the stable API. */
  setReplayHook(hook: ReplayHook | null): void {
    this.replayHook = hook;
  }

  /** What `sendFeedback()` in `@codmir/sdk/feedback` adds to a visitor's words. Not part of the stable API. */
  feedbackContext(): FeedbackContext {
    let userId: unknown;
    const replayId = (): string | null => {
      try {
        return this.replayHook?.onFeedback() ?? null;
      } catch {
        return null; // a failing replay hook never breaks feedback
      }
    };
    try {
      userId = this.userOf()?.id;
    } catch {
      // a user object with a throwing getter has no id
    }
    const { enabled, environment, release, tracePropagationTargets } = this.config;
    return {
      enabled,
      dsn: this.dsnInvalid ? "" : this.config.dsn,
      key: this.getOverseerKey(),
      environment,
      release,
      userId,
      replayId,
      lastError: this.lastError,
      breadcrumbs: this.breadcrumbsOf(),
      tracePropagationTargets,
    };
  }

  getReplaySampleRates(): { session: number; onError: number } {
    return { session: this.config.replaysSessionSampleRate, onError: this.config.replaysOnErrorSampleRate };
  }

  /** A message names a replay only when one uploads without an error marking it (never an on-error buffer). */
  private linkUploadingReplay(event: OverseerEvent): void {
    const hook = this.replayHook;
    if (!hook || typeof hook.getUploadingReplayId !== "function") return;
    try {
      const replayId = hook.getUploadingReplayId();
      if (replayId) {
        event.tags = { ...event.tags, replay_id: replayId };
        event.contexts = { ...event.contexts, replay: { replay_id: replayId } };
      }
    } catch {
      // replay must never break message capture
    }
  }

  /** While a replay records, the error carries its id (`tags.replay_id` is what the server reads). */
  private linkReplay(event: OverseerEvent): void {
    const hook = this.replayHook;
    if (!hook) return;
    try {
      const replayId = hook.getReplayId();
      if (replayId) {
        event.tags = { ...event.tags, replay_id: replayId };
        event.contexts = { ...event.contexts, replay: { replay_id: replayId } };
      }
    } catch {
      // replay must never break error capture
    }
  }

  /** The replay learns of an error only once it is queued, so an error `beforeSend` drops never uploads a replay. */
  private notifyReplay(eventId: string): void {
    try {
      this.replayHook?.onError(eventId);
    } catch {
      // replay must never break error capture
    }
  }

  /** Inside a request the user is the request's own: `setUser` sets it and leaves the client's alone. */
  setUser(user: UserContext | null): void {
    const scope = scopeForWrite();
    if (scope) scope.user = user;
    else this.user = user;
  }

  /** The request's user (`null`: nobody) when it has one, else the client's. */
  private userOf(): UserContext | null {
    const scope = getRequestScope();
    try {
      scope?.refreshUser?.();
    } catch {
      // a lookup that fails leaves the user as it was
    }
    const own = scope?.user;
    return own === undefined ? this.user : own;
  }

  /** Inside a request the key is the request's own; `null` (or an empty list) clears the key set at that level. */
  setFingerprint(fingerprint: string[] | null): void {
    const list = fingerprint ? fingerprintOf(fingerprint).fingerprint : undefined;
    const scope = scopeForWrite();
    if (scope) scope.fingerprint = list;
    else this.fingerprint = list;
  }

  /** An error's key: the capture context's, else the request's, else the client's; nothing when none is set. A copy. */
  private fingerprintOf(given: string | string[] | undefined): { fingerprint?: string[] } {
    const own = given ? fingerprintOf(given).fingerprint : undefined;
    const list = own ?? getRequestScope()?.fingerprint ?? this.fingerprint;
    return list ? { fingerprint: [...list] } : {};
  }

  /** The tags an event gets: the process-wide ones overlaid with the request's own, which win key by key. A copy. */
  private tagsOf(): Record<string, string> {
    return { ...this.tags, ...getRequestScope()?.tags };
  }

  /** The extras an event gets: the process-wide ones overlaid with the request's own, which win key by key. A copy, not yet cleaned. */
  private extrasOf(): Record<string, unknown> {
    return { ...this.extras, ...getRequestScope()?.extras };
  }

  /** A message's `extra`: the extras set by `setExtra`, cleaned, and no `extra` key at all when none are set. */
  private messageExtra(): { extra?: Record<string, unknown> } {
    const extra = sanitizeExtra(this.extrasOf());
    return Object.keys(extra).length > 0 ? { extra } : {};
  }

  /** The breadcrumbs an event gets: the process-wide ones, then the request's own, the newest `maxBreadcrumbs`. A copy. */
  private breadcrumbsOf(): Breadcrumb[] {
    const own = getRequestScope()?.breadcrumbs;
    return own ? newest([...this.breadcrumbs, ...own], this.config.maxBreadcrumbs) : newest(this.breadcrumbs, this.config.maxBreadcrumbs);
  }

  /** Inside a request the tag is the request's: it never reaches another request or the process-wide tags. */
  setTag(key: string, value: string): void {
    const scope = scopeForWrite();
    if (scope) scope.tags = { ...scope.tags, [key]: value };
    else this.tags[key] = value;
  }

  setTags(tags: Record<string, string>): void {
    const scope = scopeForWrite();
    if (scope) scope.tags = { ...scope.tags, ...tags };
    else this.tags = { ...this.tags, ...tags };
  }

  /** Inside a request the extra is the request's: it never reaches another request or the process-wide extras. Cleaned when an event is built. */
  setExtra(key: string, value: unknown): void {
    const scope = scopeForWrite();
    if (scope) scope.extras = { ...scope.extras, [key]: value };
    else this.extras[key] = value;
  }

  /** Inside a request the id is the request's own, and the client's is left alone. */
  setConversationId(conversationId: string | null): void {
    const scope = scopeForWrite();
    if (scope) scope.conversationId = conversationId;
    else this.conversationId = conversationId;
  }

  /** The request's conversation id when it has set one, else the client's. */
  getConversationId(): string | null {
    const own = getRequestScope()?.conversationId;
    return own === undefined ? this.conversationId : own;
  }

  /** Inside a request the id is the request's own, and the client's (which a batch carries) is left alone. */
  setSessionId(sessionId: string | null): void {
    const scope = scopeForWrite();
    if (scope) scope.sessionId = sessionId;
    else this.sessionId = sessionId;
  }

  /** The request's session id when it has set one, else the client's. */
  getSessionId(): string | null {
    const own = getRequestScope()?.sessionId;
    return own === undefined ? this.sessionId : own;
  }

  /** The DSN, or "" when none is set or the client turned sending off for it (see `invalid_dsn`): a reader treats that as no DSN. */
  getDsn(): string {
    return this.dsnInvalid ? "" : this.config.dsn;
  }

  /** Full ingest URL events are POSTed to; empty when no DSN is configured. */
  getIngestUrl(): string {
    return this.config.dsn && !this.dsnInvalid ? this.endpoint() : "";
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  getTracesSampleRate(): number {
    return this.config.tracesSampleRate;
  }

  /** True when `tracesSampler` is set: it decides every trace root. */
  hasTracesSampler(): boolean {
    return this.config.tracesSampler !== undefined;
  }

  /**
   * The probability `tracesSampler` gives a trace root, 0 to 1, or undefined when none is set. A boolean is 1 or 0;
   * NaN, a negative number or a non-number is 0. A throw is 0 for that root, logged once with `debug` on.
   */
  runTracesSampler(context: TracesSamplerContext): number | undefined {
    const sampler = this.config.tracesSampler;
    if (!sampler) return undefined;
    let answer: unknown;
    try {
      answer = sampler(context);
    } catch (err) {
      if (!this.samplerFailureLogged) {
        this.samplerFailureLogged = true;
        this.log("tracesSampler threw, so its trace roots are not sampled:", err);
      }
      return 0;
    }
    if (answer === true) return 1;
    if (typeof answer !== "number" || !(answer > 0)) return 0;
    return Math.min(answer, 1);
  }

  getTracePropagationTargets(): Array<string | RegExp> {
    return this.config.tracePropagationTargets;
  }

  getRelease(): string {
    return this.config.release;
  }

  getTags(): Record<string, string> {
    return this.tagsOf();
  }

  /**
   * Queues a finished transaction on the same transport as errors (batching, retry, pagehide flush).
   * `beforeSend` is an error-event hook and does not see transactions; `beforeSendTransaction` does. Their name and tags are scrubbed like an error's.
   */
  captureTransaction(transaction: TransactionEvent): void {
    if (!this.config.enabled) return;
    const scrubbed: TransactionEvent = {
      ...transaction,
      name: redactSecrets(transaction.name),
      ...(transaction.tags ? { tags: scrubTags(transaction.tags) } : {}),
    };
    const hook = this.config.beforeSendTransaction;
    if (!hook) {
      this.enqueue(scrubbed);
      return;
    }
    let result: ReturnType<NonNullable<OverseerConfig["beforeSendTransaction"]>>;
    try {
      result = hook(copyTransactionForHook(scrubbed));
    } catch (err) {
      this.transactionHookFailed(scrubbed, err);
      return;
    }
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      const pending: Promise<void> = Promise.resolve(result as PromiseLike<TransactionEvent | null>)
        .then(
          (processed) => this.afterTransactionHook(scrubbed, processed),
          (err) => this.transactionHookFailed(scrubbed, err),
        )
        .finally(() => this.pendingHooks.delete(pending));
      this.pendingHooks.add(pending);
      return;
    }
    this.afterTransactionHook(scrubbed, result as TransactionEvent | null);
  }

  /** As `afterHook`: `null` is the app dropping the transaction on purpose; anything else that is not a transaction is a failed hook. */
  private afterTransactionHook(original: TransactionEvent, processed: TransactionEvent | null | undefined): void {
    if (processed === null || processed === undefined) return;
    if (typeof processed !== "object" || Array.isArray(processed)) {
      this.transactionHookFailed(original, new Error("beforeSendTransaction returned something that is not a transaction"));
      return;
    }
    this.enqueue(processed);
  }

  private transactionHookFailed(transaction: TransactionEvent, err: unknown): void {
    this.log("beforeSendTransaction failed; dropping the transaction:", err);
    this.tellDropped(1, 0, "before_send", [{ id: transaction.event_id }]);
  }

  getEnvironment(): string {
    return this.config.environment;
  }

  /**
   * Inside a request the breadcrumb is the request's own; outside, the process-wide trail. The newest `maxBreadcrumbs`
   * (20) are kept, after `beforeBreadcrumb` has seen the breadcrumb and `hint`.
   */
  addBreadcrumb(breadcrumb: Breadcrumb, hint?: Record<string, unknown>): void {
    const crumb = this.prepareBreadcrumb(breadcrumb, hint);
    if (crumb) this.keepBreadcrumb(crumb);
  }

  /** The breadcrumb as it is kept: what `beforeBreadcrumb` made of it, its data cleaned and timestamped; null when the hook dropped it or failed. */
  private prepareBreadcrumb(breadcrumb: Breadcrumb, hint?: Record<string, unknown>): Breadcrumb | null {
    let given: Breadcrumb | null = breadcrumb;
    const hook = this.config.beforeBreadcrumb;
    if (hook) {
      try {
        const result: unknown = hook({ ...breadcrumb, ...(breadcrumb.data ? { data: { ...breadcrumb.data } } : {}) }, hint);
        // As with `beforeSend`: `null` is the app dropping it on purpose, a throw or anything else that is not one fails it, and a failed hook drops it.
        if (result === null || result === undefined) return null;
        if (typeof result !== "object" || Array.isArray(result) || typeof (result as PromiseLike<unknown>).then === "function") {
          throw new Error("beforeBreadcrumb returned something that is not a breadcrumb");
        }
        given = result as Breadcrumb;
      } catch (err) {
        this.log("beforeBreadcrumb failed; dropping the breadcrumb:", err);
        return null;
      }
    }
    return {
      ...given,
      ...(given.data ? { data: sanitizeExtra(given.data) } : {}),
      timestamp: given.timestamp || new Date().toISOString(),
    };
  }

  private keepBreadcrumb(crumb: Breadcrumb): void {
    const max = this.config.maxBreadcrumbs;
    const scope = scopeForWrite();
    if (scope) scope.breadcrumbs = newest([...(scope.breadcrumbs ?? []), crumb], max);
    else this.breadcrumbs = newest([...this.breadcrumbs, crumb], max);
  }

  /**
   * Like `addBreadcrumb`, except that a breadcrumb with the category, level and message of the newest one does not add
   * another: the newest one's `data.count` goes up (2 for the first repeat), so a message that repeats does not push the
   * rest of the trail out of the 20 an error keeps.
   */
  addRepeatedBreadcrumb(breadcrumb: Breadcrumb, hint?: Record<string, unknown>): void {
    const crumb = this.prepareBreadcrumb(breadcrumb, hint);
    if (!crumb) return;
    const scope = scopeForWrite();
    const trail = scope ? (scope.breadcrumbs ?? []) : this.breadcrumbs;
    const last = trail[trail.length - 1];
    if (!last || last.category !== crumb.category || last.level !== crumb.level || last.message !== crumb.message) {
      this.keepBreadcrumb(crumb);
      return;
    }
    const count = typeof last.data?.count === "number" ? last.data.count + 1 : 2;
    const next = [...trail.slice(0, -1), { ...last, data: { ...last.data, count } }];
    if (scope) scope.breadcrumbs = next;
    else this.breadcrumbs = next;
  }

  /** Sends everything queued: true when all of it was sent or refused, false when a batch is put back for a retry or `timeout` ms ran out first. */
  flush(timeout?: number): Promise<boolean> {
    // The server asked to be left alone: nothing goes to it before the wait ends, and the retry timer sends then.
    // A closed client has no timer left, so what it holds is reported, not kept.
    if (this.waitingForServer()) return this.closed ? this.giveUpQueued() : Promise.resolve(false);
    // A send that has looked at the queue for the last time takes nothing more: an event queued after that needs a send of its own.
    if (!this.flushing || !this.flushOpen) {
      this.flushOpen = true;
      const sending: Promise<boolean> = (this.pendingHooks.size > 0 ? this.settleHooks().then(() => this.drain()) : this.drain()).finally(() => {
        if (this.flushing === sending) this.flushing = null;
      });
      this.flushing = sending;
    }
    const sending = this.flushing;
    if (typeof timeout !== "number" || !(timeout < Infinity)) return sending;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeout), false);
      (timer as { unref?: () => void }).unref?.();
    });
    return Promise.race([sending, late]).finally(() => clearTimeout(timer));
  }

  /**
   * Stops the client and makes one last send. Resolves `true` when the queue was sent (or refused) within `timeoutMs`
   * (default 2000), `false` otherwise; it never rejects, and a caller that ignores the result is unaffected.
   */
  close(timeoutMs = 2000): Promise<boolean> {
    this.closed = true;
    retireOpenedScopes();
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.reportRateDropped();
    this.unregisterHideFlush?.();
    this.unregisterHideFlush = null;
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("pagehide", this.onPageHide);
    }
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    this.patchRuntime?.stop();
    return this.flush(timeoutMs).catch((err) => {
      this.log("Flush failed:", err);
      return false;
    });
  }

  // Private methods
  private shouldSample(rate: number): boolean {
    return Math.random() < rate;
  }

  /** `messageSampleRate` when set, else `sampleRate`. */
  private messageRate(): number {
    return this.config.messageSampleRate ?? this.config.sampleRate;
  }

  /**
   * `{ request }` from the server request in scope, else the page in a browser (origin and path), else
   * nothing: the key is absent, not undefined. Never a query string, headers or cookies.
   */
  private requestOf(): { request?: RequestData } {
    const scope = getRequestScope();
    // A scope a setter opened on its own (no url, no method) is no request.
    const request = scope?.url || scope?.method ? { url: scope.url, method: scope.method } : browserRequest();
    return request ? { request } : {};
  }

  private stackFor(stack?: string): StackFrame[] {
    const frames = parseStackTrace(stack, this.config.inAppOrigins);
    return this.config.includeSourceContext ? addSourceContext(frames) : frames;
  }

  /** True with `sendDefaultPii: true`: Express adds `clientIp` only then. */
  sendsDefaultPii(): boolean {
    return this.config.sendDefaultPii;
  }

  /** A copy of the event whose `user`, and `extra.user` (Express's), are cut down to what `sendDefaultPii` allows. */
  private withWireUser(event: OverseerEvent): OverseerEvent {
    if (event.type !== "error" && event.type !== "message") return event;
    const pii = this.config.sendDefaultPii;
    const out: OverseerEvent = { ...event };
    const user = userForWire(event.user, pii);
    if (user) out.user = user as UserContext;
    else delete out.user;
    const extraUser = event.extra?.user;
    if (extraUser !== undefined) {
      const reduced = userForWire(extraUser, pii);
      const extra = { ...event.extra };
      if (reduced) extra.user = reduced;
      else delete extra.user;
      out.extra = extra;
    }
    return out;
  }

  private sendEvent(raw: OverseerEvent, linkedToReplay = false, hint: BeforeSendHint = {}): void {
    // Before the hook and before any fingerprint: the hook and the group see the user `sendDefaultPii` allows and the
    // scrubbed text.
    const scrubbed = scrubEvent(this.withWireUser(raw));
    const debugMeta = scrubbed.debug_meta ? undefined : debugMetaFor(scrubbed);
    const event = debugMeta ? { ...scrubbed, debug_meta: debugMeta } : scrubbed;
    let result: ReturnType<NonNullable<OverseerConfig["beforeSend"]>>;
    try {
      result = this.config.beforeSend(copyForHook(event), this.hintFor(event, hint));
    } catch (err) {
      this.hookFailed(event, err);
      return;
    }
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      const pending: Promise<void> = Promise.resolve(result as PromiseLike<OverseerEvent | null>)
        .then(
          (processed) => this.afterHook(event, processed, linkedToReplay),
          (err) => this.hookFailed(event, err),
        )
        .finally(() => this.pendingHooks.delete(pending));
      this.pendingHooks.add(pending);
      return;
    }
    this.afterHook(event, result as OverseerEvent | null, linkedToReplay);
  }

  /** The hint for a hook: what the capture passed, and the default key (the one sent when the event names none) when it can be worked out. */
  private hintFor(event: OverseerEvent, hint: BeforeSendHint): BeforeSendHint {
    const out: BeforeSendHint = { ...hint };
    try {
      out.defaultFingerprint = sdkFingerprint(event as WireSourceEvent);
    } catch {
      // an event that cannot be fingerprinted has no default key to show
    }
    return out;
  }

  /** What the hook returned: `null` is the app dropping the event on purpose; anything else that is not an event is a failed hook. */
  private afterHook(original: OverseerEvent, processed: OverseerEvent | null | undefined, linkedToReplay = false): void {
    if (processed === null || processed === undefined) return;
    if (typeof processed !== "object") {
      this.hookFailed(original, new Error("beforeSend returned something that is not an event"));
      return;
    }
    if (this.rateLimited(processed)) return;
    if (processed.type === "error") this.lastError = { id: processed.id, at: Date.now() };
    this.enqueue(processed);
    if (linkedToReplay) this.notifyReplay(typeof processed.id === "string" ? processed.id : original.id);
  }

  /** True when the event is over the limit and was dropped. Only `error` and `message` events count, and only those let through. */
  private rateLimited(event: OverseerEvent): boolean {
    const limits = this.rateLimits;
    if (!limits || (event.type !== "error" && event.type !== "message")) return false;
    const now = Date.now();
    const since = now - RATE_WINDOW_MS;
    let group: string;
    try {
      group = resolveFingerprint(event as WireSourceEvent).fingerprint.join("\u0000");
    } catch {
      // An event that cannot be fingerprinted is let through, not limited.
      return false;
    }

    const recent = (times: number[]): number[] => {
      let from = 0;
      while (from < times.length && times[from] <= since) from++;
      if (from > 0) times.splice(0, from);
      return times;
    };
    const times = recent(this.groupSent.get(group) ?? []);
    if (times.length >= limits.perGroup || recent(this.allSent).length >= limits.perMinute) {
      this.log(`Rate limit: dropped an event of group "${group.split("\u0000").join(" | ")}"`);
      this.noteRateDropped(event.id);
      return true;
    }
    times.push(now);
    this.allSent.push(now);
    this.groupSent.set(group, times);
    if (this.groupSent.size > MAX_TRACKED_GROUPS) {
      for (const [key, list] of this.groupSent) if (recent(list).length === 0) this.groupSent.delete(key);
    }
    return false;
  }

  /** Collects dropped events so `onDropped` hears them in one call a second, not one per event. */
  private noteRateDropped(id: string): void {
    const pending = (this.rateDropped ??= { events: 0, ids: [] });
    pending.events++;
    if (id && pending.ids.length < MAX_REPORTED_IDS) pending.ids.push(id);
    if (this.closed) {
      this.reportRateDropped();
      return;
    }
    if (this.rateDroppedTimer) return;
    this.rateDroppedTimer = setTimeout(() => this.reportRateDropped(), 1000);
    (this.rateDroppedTimer as { unref?: () => void }).unref?.();
  }

  private reportRateDropped(): void {
    if (this.rateDroppedTimer) {
      clearTimeout(this.rateDroppedTimer);
      this.rateDroppedTimer = null;
    }
    const pending = this.rateDropped;
    if (!pending) return;
    this.rateDropped = null;
    this.tellDropped(pending.events, 0, "rate_limited", pending.ids.map((id) => ({ id })));
  }

  /** A failed hook drops the event: it may have been half way through scrubbing it. */
  private hookFailed(event: OverseerEvent, err: unknown): void {
    this.log("beforeSend failed; dropping the event:", err);
    this.tellDropped(1, 0, "before_send", [event]);
  }

  private async settleHooks(): Promise<void> {
    while (this.pendingHooks.size > 0) await Promise.allSettled([...this.pendingHooks]);
  }

  private enqueue(event: QueuedEvent): void {
    if (this.dsnInvalid) {
      const id = "event_id" in event ? event.event_id : event.id;
      this.log("The `dsn` is not an http(s) URL; not sending event", id);
      this.tellDropped(1, 0, "invalid_dsn", [{ id }]);
      return;
    }
    this.eventQueue.push(event);
    this.queuedAt.set(event, Date.now());
    let bytes = 0;
    try {
      bytes = wireEventBytes(event);
      this.queuedBytes += bytes + 1;
    } catch {
      // An event that cannot be serialized counts as 0 bytes; the send path meets it as before.
    }
    this.eventBytes.set(event, bytes);
    this.trimQueue();

    // A pending retry will pick this event up; flushing now would skip its backoff.
    if (this.retryTimer) return;

    // A full batch leaves at once.
    if (this.eventQueue.length >= MAX_BATCH_EVENTS || this.queuedBytes >= MAX_BATCH_BYTES) {
      this.flushQuietly();
      return;
    }

    // The timer is never pushed back: events leave at most 1 s after the first one waiting.
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flushQuietly(), 1000);
  }

  /** A flush nobody awaits: a failure is logged, never an unhandled rejection. */
  private flushQuietly(): void {
    this.flush().catch((err) => this.log("Flush failed:", err));
  }

  private log(...args: unknown[]): void {
    if (this.config.debug) console.log("[Overseer]", ...args);
  }

  /**
   * Keeps what is waiting, pending batches and queue together, within four limits: MAX_QUEUE_SIZE events that are not
   * transactions or logs, MAX_QUEUED_TRANSACTIONS transactions, MAX_QUEUED_LOGS log lines, and MAX_QUEUE_BYTES in all.
   * The oldest event of the type over its cap goes, so a log line never pushes an error, message or transaction out;
   * over the bytes, the oldest log lines go first, then the oldest transactions, then the oldest of everything else.
   */
  private trimQueue(): void {
    const all: QueuedEvent[] = [];
    for (const batch of this.pendingBatches) all.push(...batch.events);
    all.push(...this.eventQueue);
    const isTx = (e: QueuedEvent) => e.type === "transaction";
    const isLog = (e: QueuedEvent) => e.type === "log";
    const isOther = (e: QueuedEvent) => !isTx(e) && !isLog(e);
    let txCount = 0;
    let logCount = 0;
    let bytes = 0;
    for (const e of all) {
      if (isTx(e)) txCount++;
      else if (isLog(e)) logCount++;
      bytes += this.eventBytes.get(e) ?? 0;
    }
    const otherCount = all.length - txCount - logCount;
    if (txCount <= MAX_QUEUED_TRANSACTIONS && logCount <= MAX_QUEUED_LOGS && otherCount <= MAX_QUEUE_SIZE && bytes <= MAX_QUEUE_BYTES) return;

    const gone = new Set<QueuedEvent>();
    const causes = new Map<string, number>();
    const drop = (e: QueuedEvent, cause: string): void => {
      gone.add(e);
      bytes -= this.eventBytes.get(e) ?? 0;
      const key = `${cause}, ${e.type}`;
      causes.set(key, (causes.get(key) ?? 0) + 1);
    };
    // The oldest are first: the pending batches go ahead of the queue.
    const dropOldest = (match: (e: QueuedEvent) => boolean, count: number, cause: string): void => {
      for (let i = 0; i < all.length && count > 0; i++) {
        if (gone.has(all[i]) || !match(all[i])) continue;
        drop(all[i], cause);
        count--;
      }
    };
    dropOldest(isLog, logCount - MAX_QUEUED_LOGS, "count cap");
    dropOldest(isTx, txCount - MAX_QUEUED_TRANSACTIONS, "count cap");
    dropOldest(isOther, otherCount - MAX_QUEUE_SIZE, "count cap");
    for (const match of [isLog, isTx, isOther]) {
      for (let i = 0; i < all.length && bytes > MAX_QUEUE_BYTES; i++) {
        if (!gone.has(all[i]) && match(all[i])) drop(all[i], "bytes cap");
      }
    }

    const lost = all.filter((e) => gone.has(e));
    for (const batch of this.pendingBatches) batch.events = batch.events.filter((e) => !gone.has(e));
    this.pendingBatches = this.pendingBatches.filter((b) => b.events.length > 0);
    this.eventQueue = this.eventQueue.filter((e) => !gone.has(e));
    for (const [cause, n] of causes) this.log(`Queue full (${cause}); dropped ${n} oldest event(s) of that type`);
    this.tellDropped(lost.length, 0, "queue_full", lost);
  }

  private async drain(): Promise<boolean> {
    this.queuedBytes = 0;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    // Lowered when the server answers 413 to a batch: the halves go out first and the rest of this drain stays small.
    let maxEvents = MAX_BATCH_EVENTS;
    const retriedSmaller = new WeakSet<object>();
    // Events that could not be sent because the client has no endpoint: neither sent nor refused, so the flush is not a success.
    let unconfigured = false;
    while (this.pendingBatches.length > 0 || this.eventQueue.length > 0) {
      this.dropExpired();
      // A batch that failed goes first, as it was; only then is a new one cut from the queue. A deferred batch waits for both.
      const fresh = this.pendingBatches.findIndex((b) => !b.deferred);
      const resent =
        fresh >= 0
          ? this.pendingBatches.splice(fresh, 1)[0]
          : this.eventQueue.length === 0
            ? this.pendingBatches.shift()
            : undefined;
      const batch = resent ? resent.events : this.takeBatch(maxEvents);
      if (batch.length === 0) continue; // everything it looked at was too large and has been dropped
      const outcome = await this.sendBatch(batch);
      if (outcome.kind === "too_large") {
        if (resent) {
          if (batch.length > 1) {
            this.pendingBatches.unshift(...this.halves(batch));
            continue;
          }
        } else if (batch.length > 1) {
          maxEvents = Math.ceil(batch.length / 2);
          this.eventQueue.unshift(...batch);
          continue;
        }
        const [event] = batch;
        const crumbs = (event as { breadcrumbs?: unknown[] }).breadcrumbs;
        const smaller = retriedSmaller.has(event) ? null : withoutOldestBreadcrumbs(event, Math.ceil((crumbs?.length ?? 0) / 2));
        if (smaller) {
          retriedSmaller.add(smaller);
          const at = this.queuedAt.get(event);
          if (at !== undefined) this.queuedAt.set(smaller, at);
          this.eventQueue.unshift(smaller);
        } else {
          this.log("Server refused a single event as too large; dropping it");
          this.tellDropped(1, 413, "too_large", batch);
        }
        continue;
      }
      if (outcome.kind === "ok") {
        this.retryAttempt = 0;
        continue;
      }
      if (outcome.kind === "drop") continue;
      if (outcome.kind === "not_configured") {
        unconfigured = true;
        continue;
      }

      if (this.closed) {
        // close() makes one last attempt; a failure then is final, for the batch and for everything behind it.
        this.tellDropped(batch.length, 0, "closed", batch);
        this.reportQueuedClosed();
        this.flushOpen = false;
        return false;
      }
      if (this.refused(batch, resent, outcome.serverStatus)) {
        this.retryAttempt = 0;
        continue;
      }
      this.scheduleRetry(outcome.retryAfterMs);
      this.flushOpen = false;
      return false;
    }
    this.flushOpen = false;
    return !unconfigured;
  }

  /** Reports as `closed`, and removes, everything still waiting: pending batches and queue. */
  private reportQueuedClosed(): void {
    const rest: QueuedEvent[] = [];
    for (const batch of this.pendingBatches) rest.push(...batch.events);
    rest.push(...this.eventQueue);
    this.pendingBatches = [];
    this.eventQueue = [];
    this.queuedBytes = 0;
    if (rest.length > 0) {
      this.log(`Closed with ${rest.length} event(s) unsent; dropping them`);
      this.tellDropped(rest.length, 0, "closed", rest);
    }
  }

  /** The server's wait is running: its `Retry-After` has not passed. */
  private waitingForServer(): boolean {
    return this.serverWaitUntil > Date.now();
  }

  /** The last send of a closed client, when the server asked for a wait: nothing is sent, and what is held is reported. */
  private async giveUpQueued(): Promise<boolean> {
    await this.settleHooks();
    this.reportQueuedClosed();
    return false;
  }

  /** The two halves of a batch, each a batch of its own with a fresh count. */
  private halves(batch: QueuedEvent[]): PendingBatch[] {
    const mid = Math.ceil(batch.length / 2);
    const half = (events: QueuedEvent[]): PendingBatch => ({ events, failures: 0, status: 0, okAtFail: this.okSeq, deferred: false });
    return [half(batch.slice(0, mid)), half(batch.slice(mid))];
  }

  /**
   * Keeps a batch that failed, whole, for its next try. An answer of 5xx counts against it, but it is the batch's fault
   * only while the server takes other requests:
   * - {@link MAX_SERVER_ERROR_ATTEMPTS} such answers and a 2xx to something else since the previous one: a batch of several
   *   is split in half, a single event is dropped as `retry_exhausted`, and the next try need not wait (true is returned);
   * - the same count with no 2xx in between: the server may be failing everything, so the batch is deferred, whole.
   */
  private refused(batch: QueuedEvent[], before: PendingBatch | undefined, serverStatus: number | undefined): boolean {
    const failures = (before?.failures ?? 0) + (serverStatus === undefined ? 0 : 1);
    const status = serverStatus ?? before?.status ?? 0;
    const entry: PendingBatch = {
      events: batch,
      failures,
      status,
      okAtFail: serverStatus === undefined ? (before?.okAtFail ?? this.okSeq) : this.okSeq,
      deferred: serverStatus === undefined && before?.deferred === true,
    };
    let acted = false;
    if (serverStatus !== undefined && failures >= MAX_SERVER_ERROR_ATTEMPTS) {
      if (this.okSeq > (before?.okAtFail ?? this.okSeq)) {
        acted = true;
        if (batch.length > 1) {
          this.log(`Batch of ${batch.length} event(s) got ${failures} answers of 5xx while the server took other requests; splitting it`);
          this.pendingBatches.unshift(...this.halves(batch));
        } else {
          this.log(`Event got ${failures} answers of 5xx while the server took other requests; dropping it`);
          this.tellDropped(1, status, "retry_exhausted", batch);
        }
      } else {
        this.log(`Batch of ${batch.length} event(s) got ${failures} answers of 5xx and nothing else was answered; setting it aside`);
        entry.deferred = true;
      }
    }
    if (!acted) {
      if (entry.deferred) this.pendingBatches.push(entry);
      else this.pendingBatches.unshift(entry);
    }
    this.trimQueue();
    return acted;
  }

  /** Drops, and reports as `expired`, every event that has waited longer than {@link MAX_EVENT_AGE_MS}, queued or in a pending batch. */
  private dropExpired(): void {
    const limit = Date.now() - MAX_EVENT_AGE_MS;
    const expired: QueuedEvent[] = [];
    const live = (event: QueuedEvent): boolean => {
      if ((this.queuedAt.get(event) ?? Infinity) >= limit) return true;
      expired.push(event);
      return false;
    };
    if (this.eventQueue.some((e) => !((this.queuedAt.get(e) ?? Infinity) >= limit))) this.eventQueue = this.eventQueue.filter(live);
    for (const batch of this.pendingBatches) {
      if (batch.events.some((e) => !((this.queuedAt.get(e) ?? Infinity) >= limit))) batch.events = batch.events.filter(live);
    }
    this.pendingBatches = this.pendingBatches.filter((b) => b.events.length > 0);
    if (expired.length > 0) {
      this.log(`Dropped ${expired.length} event(s) unsent for over 24 hours`);
      this.tellDropped(expired.length, 0, "expired", expired);
    }
  }

  /**
   * Takes the next request's events off the queue: up to `maxEvents`, and while the body stays within
   * MAX_BATCH_BYTES. Always one event at least; one that cannot fit alone loses breadcrumbs, or is dropped.
   */
  private takeBatch(maxEvents: number): QueuedEvent[] {
    const base = utf8Bytes(this.body([]));
    let bytes = base;
    const batch: QueuedEvent[] = [];
    while (this.eventQueue.length > 0 && batch.length < maxEvents) {
      let event = this.eventQueue[0];
      let size: number;
      try {
        size = wireEventBytes(event);
      } catch (err) {
        this.eventQueue.shift();
        this.unserializable(event, err);
        continue;
      }
      if (base + size > MAX_BATCH_BYTES) {
        const fitted = fitEventToBytes(event, MAX_BATCH_BYTES - base);
        if (!fitted) {
          this.eventQueue.shift();
          this.log("Event is over the size cap even clipped and with no breadcrumbs; dropping it");
          this.tellDropped(1, 0, "too_large", [event]);
          continue;
        }
        const at = this.queuedAt.get(event);
        event = fitted;
        size = wireEventBytes(fitted);
        this.eventQueue[0] = fitted;
        this.eventBytes.set(fitted, size);
        if (at !== undefined) this.queuedAt.set(fitted, at);
      }
      const added = size + (batch.length > 0 ? 1 : 0);
      if (batch.length > 0 && bytes + added > MAX_BATCH_BYTES) break;
      this.eventQueue.shift();
      batch.push(event);
      bytes += added;
    }
    return batch;
  }

  /** An event that cannot be written as JSON (a `toJSON` or getter that throws) can never be sent: the caller has removed it. */
  private unserializable(event: QueuedEvent, err: unknown): void {
    this.log("Event cannot be serialized; dropping it:", err);
    this.tellDropped(1, 0, "unserializable", [event]);
  }

  private scheduleRetry(retryAfterMs?: number): void {
    // close() makes one last attempt; a failure then is final, or a closed client would keep posting with backoff.
    if (this.closed) return;
    // The client's own backoff stops at RETRY_MAX_MS; a wait the server asked for is kept up to an hour.
    const asked = Math.min(RETRY_AFTER_MAX_MS, retryAfterMs ?? 0);
    const delay = Math.max(retryDelayMs(this.retryAttempt), asked);
    this.serverWaitUntil = asked > 0 ? Date.now() + asked : 0;
    this.retryAttempt++;
    this.log(`Send failed; retrying in ${delay}ms (attempt ${this.retryAttempt})`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.serverWaitUntil = 0;
      this.flushQuietly();
    }, delay);
    // Do not keep a Node process alive just to retry telemetry.
    (this.retryTimer as { unref?: () => void }).unref?.();
  }

  private endpoint(): string {
    return ingestUrl(this.config.dsn);
  }

  private requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const authKey = this.config.clientKey || this.config.overseerKey;
    if (authKey) headers["x-overseer-key"] = authKey;
    return headers;
  }

  private body(events: QueuedEvent[]): string {
    return buildBody(events, {
      service: this.config.service,
      environment: this.config.environment,
      release: this.config.release,
      // The client's own, never a request's: a batch holds events of many requests, and each carries its own in `contexts.session`.
      sessionId: this.sessionId,
    });
  }

  private tellDropped(events: number, status: number, reason?: unknown, which?: ReadonlyArray<object | undefined>): void {
    // An error or message event carries `id`, a transaction `event_id`.
    const eventIds = which?.flatMap((e) => {
      const { id, event_id } = (e ?? {}) as { id?: string; event_id?: string };
      return id || event_id ? [(id || event_id) as string] : [];
    });
    this.inDroppedHook++;
    try {
      this.config.onDropped?.({ events, status, ...(typeof reason === "string" ? { reason } : {}), ...(eventIds?.length ? { eventIds } : {}) });
    } catch {
      // the app's hook never breaks the sending
    } finally {
      this.inDroppedHook--;
    }
  }

  private async sendBatch(
    events: QueuedEvent[],
  ): Promise<SendOutcome> {
    if (!this.config.dsn) {
      this.log("No `clientKey` (and no `dsn`) is set; not sending, events:", events);
      this.tellDropped(events.length, 0, "not_configured", events);
      return { kind: "not_configured" };
    }

    // A request that never answers is given up on and retried, so it cannot hold back every later flush. The race frees
    // the queue in every runtime; the signal, where this runtime's fetch takes it, also frees the socket.
    const limit = requestTimeoutMs();
    const abort = typeof AbortController === "function" ? new AbortController() : null;
    const signal = abort && signalAccepted(abort.signal) ? abort.signal : undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<SendOutcome>((resolve) => {
      deadline = setTimeout(() => {
        this.log(`No answer in ${limit} ms; retrying`);
        resolve({ kind: "retry" });
        abort?.abort();
      }, limit);
      // Never keep a Node process alive for a request that may not answer.
      (deadline as { unref?: () => void }).unref?.();
    });
    try {
      return await Promise.race([this.sendBatchOnce(events, signal), timedOut]);
    } finally {
      clearTimeout(deadline);
    }
  }

  private async sendBatchOnce(
    events: QueuedEvent[],
    signal: AbortSignal | undefined,
  ): Promise<SendOutcome> {
    let res: Response;
    try {
      res = await fetch(this.endpoint(), {
        method: "POST",
        headers: this.requestHeaders(),
        body: this.body(events),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      this.log("Network error:", err);
      return { kind: "retry" };
    }

    if (res.ok) {
      this.okSeq++;
      if (this.config.debug || this.config.onDropped) {
        const dropped = await readDroppedEvents(res);
        if (dropped.length > 0) {
          this.log("Server dropped events:", dropped);
          this.tellDropped(dropped.length, res.status, dropped[0]?.reason, dropped.map((d) => events[d?.index]));
        }
      }
      return { kind: "ok" };
    }

    if (res.status === 413) {
      this.log(`Server refused a batch of ${events.length} event(s) as too large`);
      return { kind: "too_large" };
    }
    if (!isRetryableStatus(res.status)) {
      this.log(`Server rejected a batch of ${events.length} event(s) with ${res.status}; not retrying`);
      this.tellDropped(events.length, res.status, undefined, events);
      return { kind: "drop" };
    }
    return {
      kind: "retry",
      retryAfterMs: retryAfterMs(res),
      ...(res.status >= 500 ? { serverStatus: res.status } : {}),
    };
  }

  /**
   * Page is going away or hidden: send what is queued with `keepalive` so the request outlives the page.
   * `sendBeacon` is not used: it cannot set the `x-overseer-key` header, and the ingest route reads the
   * telemetry key only from that header or `Authorization`, so a beacon would arrive unkeyed and have its errors dropped.
   */
  private flushOnHide(): void {
    if (this.eventQueue.length === 0 && this.pendingBatches.length === 0) return;
    // Nothing can be sent, but the page is going away: report what is queued now, not on a timer that may never fire.
    if (!this.config.dsn) return this.flushQuietly();
    if (typeof fetch !== "function") return;
    // The server asked to be left alone. What waits stays queued, unreported, for the retry timer: a hidden tab can come back.
    if (this.waitingForServer()) return;
    this.queuedBytes = 0;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    // A pending batch is one unit: sent first, as it is, if its body fits the budget, and otherwise it stays pending.
    // It is never cut again, so its ids, and the server's key for it, do not change.
    // A deferred batch stays where it is: the server was failing everything it was sent.
    for (const unit of this.pendingBatches.filter((b) => !b.deferred)) {
      let body: string;
      try {
        body = this.body(unit.events);
      } catch {
        continue; // the next drain finds out which event cannot be written
      }
      const release = claimKeepalive(utf8Bytes(body));
      if (!release) continue;
      this.pendingBatches.splice(this.pendingBatches.indexOf(unit), 1);
      this.sendOnHide(unit.events, body, release, unit);
    }

    // Log lines take no part in the hide flush: the keepalive budget (60,000 bytes) is shared with errors and the replay,
    // and logs give way. They stay queued, in their place, for the next normal flush. A pending batch above went whole,
    // so one that already held log lines still carried them.
    const queued = this.eventQueue;
    this.eventQueue = queued.filter((e) => e.type !== "log");
    try {
      while (this.eventQueue.length > 0) {
        let size = 300;
        let n = 0;
        while (n < this.eventQueue.length && n < MAX_BATCH_EVENTS) {
          let bytes: number;
          try {
            bytes = wireEventBytes(this.eventQueue[n]);
          } catch (err) {
            this.unserializable(this.eventQueue.splice(n, 1)[0], err);
            continue;
          }
          size += bytes + 1;
          if (n > 0 && size > KEEPALIVE_MAX_BYTES) break;
          n++;
        }
        if (n === 0) continue; // everything it looked at was unserializable and has been dropped
        let batch = this.eventQueue.slice(0, n);
        let body = this.body(batch);
        // An event that cannot fit the limit alone loses breadcrumbs, oldest first, as on the normal path, or is dropped
        // when none are left to lose. Behind it the queue goes on.
        const original = batch[0];
        let fitted: QueuedEvent | undefined;
        if (n === 1 && utf8Bytes(body) > KEEPALIVE_MAX_BYTES) {
          const base = utf8Bytes(this.body([]));
          // It keeps room for a small event right behind it, so one oversize event does not use the whole budget alone.
          let behind = 0;
          try {
            behind = this.eventQueue.length > 1 ? base + wireEventBytes(this.eventQueue[1]) : 0;
          } catch {
            // the loop above drops it when it gets there
          }
          if (behind > KEEPALIVE_MAX_BYTES / 2) behind = 0;
          fitted = (behind > 0 ? fitEventToBytes(original, KEEPALIVE_MAX_BYTES - base - behind) : null) ?? fitEventToBytes(original, KEEPALIVE_MAX_BYTES - base) ?? undefined;
          if (!fitted) {
            this.eventQueue.shift();
            this.log("Event is over the keepalive limit with no breadcrumbs left; dropping it");
            this.tellDropped(1, 0, "too_large", [original]);
            continue;
          }
          batch = [fitted];
          body = this.body(batch);
        }
        // The SDK's keepalive budget is shared with the replay: a batch that does not fit stays queued, and the normal
        // flush sends it, without keepalive, if the page lives. A trimmed event is kept in full until its request is made.
        const release = claimKeepalive(utf8Bytes(body));
        if (!release) break;
        this.eventQueue.splice(0, n);
        if (fitted) {
          const at = this.queuedAt.get(original);
          if (at !== undefined) this.queuedAt.set(fitted, at);
        }
        this.sendOnHide(batch, body, release);
      }
    } finally {
      // The logs go back in their place even if the loop threw. An event captured while it ran (an `onDropped` hook may
      // capture one) is in the live queue and not in `queued`: it goes behind them, never lost.
      const left = new Set(this.eventQueue);
      const known = new Set(queued);
      this.eventQueue = [...queued.filter((e) => e.type === "log" || left.has(e)), ...this.eventQueue.filter((e) => !known.has(e))];
    }
    if (this.eventQueue.length > 0 || this.pendingBatches.length > 0) {
      this.queuedBytes = this.eventQueue.reduce((sum, event) => {
        try {
          return sum + wireEventBytes(event) + 1;
        } catch {
          return sum;
        }
      }, 0);
      this.armFlush();
    }
  }

  /** One keepalive request for a batch. When the server does not take it for a reason a retry could cure, it becomes a pending batch, whole. */
  private sendOnHide(batch: QueuedEvent[], body: string, release: () => void, before?: PendingBatch): void {
    const failed = (status?: number, retryAfterMs?: number): void => {
      if (this.refused(batch, before, status !== undefined && status >= 500 ? status : undefined)) {
        this.retryAttempt = 0;
        this.armFlush();
        return;
      }
      // The batch was kept for another try: it waits the retry backoff, and the server's Retry-After, like a failed normal send.
      if (this.closed) return;
      if (this.retryTimer) {
        if (!retryAfterMs) return;
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      this.scheduleRetry(retryAfterMs);
    };
    fetch(this.endpoint(), {
      method: "POST",
      headers: this.requestHeaders(),
      body,
      keepalive: true,
    })
      .then(async (res) => {
        if (res.ok) {
          this.okSeq++;
          if (this.config.debug || this.config.onDropped) {
            const dropped = await readDroppedEvents(res);
            if (dropped.length > 0) {
              this.log("Server dropped events:", dropped);
              this.tellDropped(dropped.length, res.status, dropped[0]?.reason, dropped.map((d) => batch[d?.index]));
            }
          }
        } else if (res.status === 413 || isRetryableStatus(res.status)) {
          // A 413 is kept whole too: the normal send answers it by cutting the batch in half, then the event's breadcrumbs.
          failed(res.status, retryAfterMs(res));
        } else {
          this.log(`Server rejected a batch of ${batch.length} event(s) with ${res.status}; not retrying`);
          this.tellDropped(batch.length, res.status, undefined, batch);
        }
      })
      .catch(() => failed())
      .finally(release);
  }

  /** Sends what is waiting a second from now, unless a send or a retry is already due. */
  private armFlush(): void {
    if (this.closed || this.flushTimer || this.retryTimer) return;
    this.flushTimer = setTimeout(() => this.flushQuietly(), 1000);
  }

  getClientKey(): string {
    return this.config.clientKey;
  }

  getOverseerKey(): string {
    return this.config.clientKey || this.config.overseerKey;
  }
}

/** The server's Retry-After, in ms, when it sent a usable one. */
function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers?.get?.("retry-after")?.trim();
  if (!raw) return undefined;
  // Whole seconds, or an HTTP date: its distance from now. A date already past, or anything else, is no wait.
  const wait = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
  return Number.isFinite(wait) && wait > 0 ? wait : undefined;
}

// =============================================================================
// Singleton & Exports
// =============================================================================

let client: OverseerClient | null = null;

/** Where `init()` leaves the client for another copy of this module: `getClient()` of a sibling entry. */
const CLIENT_SLOT = Symbol.for("codmir.overseer.client");

const slots = globalThis as Record<symbol, unknown>;

/** The slot's value when it is one of this SDK's clients, else null: a foreign value there is no client. */
function slotClient(): OverseerClient | null {
  const value = slots[CLIENT_SLOT] as Partial<OverseerClient> | null | undefined;
  if (typeof value !== "object" || value === null) return null;
  if (typeof value.captureException !== "function" || (value as Record<symbol, unknown>)[CLIENT_MARKER] !== true) return null;
  return value as OverseerClient;
}

/** Ends the process hooks `captureProcessErrors` installed; null when none are. */
let stopProcessErrors: (() => void) | null = null;

export function init(config: OverseerConfig = {}): void {
  // The client being replaced stops here: its timers, retries, listeners and runtime patches.
  stopProcessErrors?.();
  stopProcessErrors = null;
  void client?.close();
  client = new OverseerClient(config);
  client.init();
  if (config.captureProcessErrors === true) {
    stopProcessErrors = installProcessErrors({
      capture: (error, context) => captureException(error, context),
      flush: (timeoutMs) => flush(timeoutMs),
    });
  }
  // The slot lets `@codmir/sdk/feedback` and `@codmir/sdk/logs` find the client without importing this module.
  slots[CLIENT_SLOT] = client;
}

/**
 * This copy's own client, else the one another copy of the module left in the slot. A bundler may load the SDK once
 * per server layer (Next.js: instrumentation, each route), and only the copy that ran `init` has a client of its own.
 */
export function getClient(): OverseerClient | null {
  return client ?? slotClient();
}

export function captureException(error: Error | unknown, context?: CaptureContext | Record<string, unknown>): string {
  return getClient()?.captureFrom(error, context, captureException) || "";
}

export function captureMessage(message: string, level?: SeverityLevel): string {
  return getClient()?.captureMessage(message, level) || "";
}

/**
 * Queues one log line, when `sendLogs: true` was passed to `init`; with the flag off it does nothing. Returns the event
 * id, or "" when nothing was queued. A `level` of `"warning"` is sent as `warn`; the default is `info`. Never throws.
 *
 * @example
 * ```typescript
 * import { init, captureLog } from "@codmir/sdk";
 *
 * init({ clientKey: "osk_live_example", sendLogs: true });
 * captureLog("checkout finished", { level: "info", attributes: { orderId: "o_123", items: 3 } });
 * ```
 */
export function captureLog(message: string, options?: CaptureLogOptions): string {
  return getClient()?.captureLog(message, options) || "";
}

export function setUser(user: UserContext | null): void {
  getClient()?.setUser(user);
}

export function setTag(key: string, value: string): void {
  getClient()?.setTag(key, value);
}

export function setTags(tags: Record<string, string>): void {
  getClient()?.setTags(tags);
}

export function setFingerprint(fingerprint: string[] | null): void {
  getClient()?.setFingerprint(fingerprint);
}

export function addBreadcrumb(breadcrumb: Breadcrumb, hint?: Record<string, unknown>): void {
  getClient()?.addBreadcrumb(breadcrumb, hint);
}

/** `addBreadcrumb`, except that a repeat of the newest breadcrumb raises its `data.count` instead of adding one. */
export function addRepeatedBreadcrumb(breadcrumb: Breadcrumb, hint?: Record<string, unknown>): void {
  getClient()?.addRepeatedBreadcrumb(breadcrumb, hint);
}

export function flush(timeout?: number): Promise<boolean> {
  return getClient()?.flush(timeout) || Promise.resolve(true);
}

/**
 * Closes this copy's own client and empties the slot when it holds that client; another copy's client is left alone.
 * Removes the hooks `captureProcessErrors` installed and the page listeners any entry installed. Resolves `true` when the queue was sent within `timeoutMs`
 * (default 2000), `false` otherwise, so a shutdown hook can wait for it; a caller that ignores the result is unaffected.
 */
export function close(timeoutMs?: number): Promise<boolean> {
  stopProcessErrors?.();
  stopProcessErrors = null;
  stopPageErrors();
  const sent = client ? client.close(timeoutMs) : Promise.resolve(true);
  if (client && slots[CLIENT_SLOT] === client) delete slots[CLIENT_SLOT];
  return sent;
}

export function setConversationId(conversationId: string | null): void {
  getClient()?.setConversationId(conversationId);
}

export function getConversationId(): string | null {
  return getClient()?.getConversationId() || null;
}

export function setSessionId(sessionId: string | null): void {
  getClient()?.setSessionId(sessionId);
}

export function getSessionId(): string | null {
  return getClient()?.getSessionId() || null;
}

export function getDsn(): string {
  return getClient()?.getDsn() || "";
}

export function getEnvironment(): string {
  return getClient()?.getEnvironment() || "development";
}

/** True when the client was started with `sendDefaultPii: true`. */
export function sendsDefaultPii(): boolean {
  return getClient()?.sendsDefaultPii() ?? false;
}

export function getClientKey(): string {
  return getClient()?.getClientKey() || "";
}

export function getOverseerKey(): string {
  return getClient()?.getOverseerKey() || "";
}

export { OverseerClient };
export { PatchRuntime } from "./patch-runtime";
export type { SelfHealingConfig, PatchManifest, PatchEntry, PatchOp } from "./patch-runtime";

/** The transaction as `beforeSendTransaction` sees it: its own copies of `tags`, `measurements` and each span with its `tags` and `data`. */
function copyTransactionForHook(tx: TransactionEvent): TransactionEvent {
  return {
    ...tx,
    ...(tx.tags ? { tags: { ...tx.tags } } : {}),
    ...(tx.measurements ? { measurements: { ...tx.measurements } } : {}),
    ...(tx.sdk ? { sdk: { ...tx.sdk } } : {}),
    spans: tx.spans.map((s) => ({ ...s, ...(s.tags ? { tags: { ...s.tags } } : {}), ...(s.data ? { data: { ...s.data } } : {}) })),
  };
}

/** The event as `beforeSend` sees it: its own copies of `user`, each breadcrumb and its `data`, and `contexts`, so edits never reach the app's objects or the shared breadcrumb buffer. */
function copyForHook(event: OverseerEvent): OverseerEvent {
  const copy: OverseerEvent = { ...event };
  if (event.user) copy.user = { ...event.user };
  if (event.breadcrumbs) copy.breadcrumbs = event.breadcrumbs.map((b) => ({ ...b, ...(b.data ? { data: { ...b.data } } : {}) }));
  if (event.contexts) {
    copy.contexts = Object.fromEntries(
      Object.entries(event.contexts).map(([k, v]) => [k, v && typeof v === "object" && !Array.isArray(v) ? { ...(v as object) } : v]),
    );
  }
  return copy;
}

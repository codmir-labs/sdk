/**
 * Shared core of the server request tracing wrappers: `@codmir/sdk/nextjs/server`, `/hono` and
 * `/remix/server`. Needs `AsyncLocalStorage` (Node, Bun, Deno, Next.js Edge, Workers with `nodejs_als` or `nodejs_compat`): it installs it as
 * the active-span store so concurrent requests never see each other's span. Not re-exported from `tracing/index` because that entry is also bundled for
 * browsers, which have no `node:async_hooks`.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { maskPathSecrets } from "../overseer/url-scrub";
import { setContextStrategy, withActiveSpan } from "./context";
import { endRequestScope, rememberThrownScope, requestScopeFrom, shareRequestScopeStore, withRequestScope, type RequestScope } from "../overseer/request-scope";
import { flushInBackground, isServerlessRuntime } from "../overseer/flush-in-background";
import { startTransaction } from "./index";
import type { Span, Transaction } from "./span";

export { flushInBackground } from "../overseer/flush-in-background";

let als: AsyncLocalStorage<Span> | undefined;
const STORE_SLOT = Symbol.for("codmir.tracing.store");

/**
 * The one place a Node async context strategy is installed: Express, Next.js, Hono and Remix all call
 * this on their first request. Idempotent, so any mix of wrappers in one process shares one AsyncLocalStorage and
 * agrees on the active span. Ids come from `globalThis.crypto`, so this module imports no Node built-in but `node:async_hooks`.
 */
export function installNodeTracingContext(): void {
  if (als) return;
  // One store per process, in a slot, so a copy of this module that comes second (Next.js bundles one per layer) shares it.
  const slots = globalThis as Record<symbol, AsyncLocalStorage<Span> | undefined>;
  const store = slots[STORE_SLOT] ?? (slots[STORE_SLOT] = new AsyncLocalStorage<Span>());
  als = store;
  setContextStrategy({ get: () => store.getStore(), run: (span, fn) => store.run(span, fn) });
  // The request an error is captured under rides the same install, so it is per async flow too.
  shareRequestScopeStore(() => new AsyncLocalStorage<RequestScope>());
}

/**
 * How long a relayed response body may stay unread and uncancelled before its transaction and scope end anyway. A runtime
 * or framework can drop a body without reading or cancelling it (Next.js does for a HEAD request), and then nothing
 * would ever end the request. Five minutes is longer than a normal response, so long streams such as server-sent
 * events keep their real duration; only a body nobody finishes is cut off, and its transaction gets the tag `codmir.stream_timed_out`.
 */
export const STREAM_END_BACKSTOP_MS = 5 * 60 * 1000;

export interface ServerRequestInfo {
  method: string;
  /** The route pattern when known (`/users/:id`), else the request path. Never a query string. */
  route: string;
  /** The incoming `traceparent` header value, if any. */
  traceparent?: string | null;
  /** The request URL: errors captured while `fn` runs carry its origin and path, never its query. */
  url?: string | null;
  /**
   * The request's `Host` and `X-Forwarded-Proto` headers. A usable `host` gives the request its origin, whatever `url` says
   * (a self-hosted Next server fills `url` with `http://localhost:PORT`); `protocol` falls back to the URL's own.
   */
  host?: string | null;
  protocol?: string | null;
  /**
   * Send the transaction before the request's promise settles. Default: on a serverless runtime only (`VERCEL`,
   * `AWS_LAMBDA_FUNCTION_NAME`, `NETLIFY`, `K_SERVICE`, or a Next.js request with `waitUntil`); a long-running server
   * does not flush per request.
   */
  flushOnEnd?: boolean;
  /** Called once the transaction and the scope have ended: with the handler's result, or, for a streamed `Response`, with its body. */
  onEnded?: () => void;
}

/** Anything with a numeric `status`: a fetch `Response`, a Hono/Next response. */
function statusOf(value: unknown): number | undefined {
  const status = (value as { status?: unknown } | null | undefined)?.status;
  return typeof status === "number" ? status : undefined;
}

/** Applies the response status to the transaction: 5xx is `error`, everything else `ok`. */
export function finishWithStatus(tx: Transaction, status: number | undefined): void {
  if (status !== undefined) tx.setData("http.response.status_code", status);
  tx.setStatus(status !== undefined && status >= 500 ? "error" : "ok");
  tx.end();
}

/** The path of a request URL, without query string or fragment; `/` for something unparseable. */
export function pathOf(url: string): string {
  try {
    return maskPathSecrets(new URL(url, "http://localhost").pathname) || "/";
  } catch {
    return "/";
  }
}

/**
 * Opens an `http.server` transaction (continuing `info.traceparent`) named `METHOD route`, runs `fn` inside it,
 * and ends it with the result's status. A result or a thrown value that carries a `status` (a `Response`, as
 * Remix throws for redirects and 4xx) is classified by that status and, if thrown, rethrown. Any other throw
 * marks the transaction `error` and rethrows. Whether it is sent is `startTransaction`'s call (`tracesSampler`, else `tracesSampleRate`).
 *
 * `resolveRoute` lets the caller refine the name once `fn` has run (Hono knows its matched route only then).
 */
export async function traceServerRequest<T>(
  info: ServerRequestInfo,
  fn: (tx: Transaction) => T | Promise<T>,
  resolveRoute?: () => string | undefined,
): Promise<T> {
  installNodeTracingContext();
  const method = info.method.toUpperCase();
  // One scope for the whole request, so the transaction ends with the tags the request set.
  const scope = info.url ? requestScopeFrom({ url: info.url, method, host: info.host, protocol: info.protocol, preferHost: true }) : undefined;
  const inScope = <R>(f: () => R): R => (scope ? withRequestScope(scope, f) : f());

  const tx = startTransaction({
    op: "http.server",
    name: `${method} ${info.route}`,
    traceparent: info.traceparent,
    data: { "http.request.method": method },
    ...(scope ? { request: { method, url: scope.url } } : {}),
  });
  const rename = (): void => {
    const route = resolveRoute?.();
    if (route) tx.name = `${method} ${route}`;
  };

  const flushAfter = async (): Promise<void> => {
    if (info.flushOnEnd ?? isServerlessRuntime()) await flushInBackground(2000);
  };

  // The request ends when its response has been sent: the transaction ends, and so does the scope, so work the
  // handler left running (a timer, a refresher) is no longer this request.
  const settle = (status: number | undefined, failed = false, timedOut = false): void => {
    inScope(() => {
      rename();
      if (timedOut) tx.setTag("codmir.stream_timed_out", "true");
      if (failed) {
        tx.setStatus("error");
        tx.end();
      } else finishWithStatus(tx, status);
    });
    if (scope) endRequestScope(scope);
    try {
      info.onEnded?.();
    } catch {
      // a callback never breaks the request
    }
  };

  let result: T;
  try {
    result = await inScope(() => withActiveSpan(tx, () => fn(tx)));
  } catch (err) {
    // Next calls its error hook with this same object, outside the scope: keep the user and tags the route set for it.
    if (scope) rememberThrownScope(err, scope);
    const thrownStatus = statusOf(err);
    settle(thrownStatus, thrownStatus === undefined);
    await flushAfter();
    throw err;
  }
  // A HEAD response has no body for the server to read, and Next.js never reads or cancels it: end at once.
  const streamed =
    method === "HEAD"
      ? undefined
      : streamUntilEnd(result, (status, failed, timedOut) => {
          settle(status, failed, timedOut);
          return flushAfter();
        });
  if (streamed) return streamed as T;
  settle(statusOf(result));
  await flushAfter();
  return result;
}

/**
 * A `Response` with a body, as one whose body is piped through a transform that reports when the body has ended: read to
 * the end (`flush`), cancelled by the client, or failed midway. Status, status text and headers are the original's. Returns
 * undefined, and the caller ends the transaction at once, for a result that is not a `Response`, a `Response` with no body
 * or one whose body is already taken, and on a runtime without `ReadableStream`. A body that has neither ended nor been
 * cancelled after `STREAM_END_BACKSTOP_MS` ends with `timedOut` set.
 */
function streamUntilEnd(result: unknown, done: (status: number, failed: boolean, timedOut: boolean) => Promise<void>): Response | undefined {
  if (typeof Response === "undefined" || typeof ReadableStream === "undefined" || !(result instanceof Response)) return undefined;
  const body = result.body;
  if (!body || body.locked || result.bodyUsed || (result as { webSocket?: unknown }).webSocket) return undefined;
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const end = (failed: boolean, timedOut = false): Promise<void> => {
    if (ended) return Promise.resolve();
    ended = true;
    if (timer !== undefined) clearTimeout(timer);
    return done(result.status, failed, timedOut).catch(() => undefined);
  };
  timer = setTimeout(() => void end(false, true), STREAM_END_BACKSTOP_MS);
  // A pending backstop never keeps the process alive.
  (timer as { unref?: () => void }).unref?.();
  const source = body.getReader();
  const out = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await source.read();
        if (chunk.done) {
          await end(false);
          controller.close();
        } else controller.enqueue(chunk.value);
      } catch (err) {
        await end(true);
        controller.error(err);
      }
    },
    async cancel(reason) {
      await end(false);
      await source.cancel(reason).catch(() => undefined);
    },
  });
  return new Response(out, { status: result.status, statusText: result.statusText, headers: result.headers });
}

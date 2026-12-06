/**
 * @codmir/sdk/hono: `http.server` transactions for Hono.
 *
 * ```ts
 * import { Hono } from "hono";
 * import { codmirTracing } from "@codmir/sdk/hono";
 *
 * const app = new Hono();
 * app.use(codmirTracing());
 * app.get("/users/:id", (c) => c.json({ id: c.req.param("id") }));
 * ```
 *
 * Needs `AsyncLocalStorage`: Node, Bun, Deno, and Workers with `nodejs_als` or `nodejs_compat`. Continues an incoming `traceparent`; nothing is
 * sent unless `tracesSampleRate` is above 0 (default 0). `hono` itself is an optional peer dependency.
 */

import type { MiddlewareHandler } from "hono";
import { flushInBackground } from "../overseer/flush-in-background";
import { pathOf, traceServerRequest } from "../tracing/server";

/**
 * Names the transaction by the matched route (`GET /users/:id`), falling back to the URL path. A handler that
 * throws is caught by Hono's `onError`, so a 5xx response or a captured `c.error` both mark the transaction
 * `error`.
 */
export function codmirTracing(): MiddlewareHandler {
  return async (c, next) => {
    const request = c.req.raw;
    let onEnded = (): void => {};
    const ended = new Promise<void>((resolve) => (onEnded = resolve));
    const traced = await traceServerRequest(
      {
        method: request.method,
        route: pathOf(request.url),
        traceparent: request.headers.get("traceparent"),
        url: request.url,
        onEnded,
      },
      async (tx) => {
        await next();
        // Hono turns a handler's throw into c.error plus the onError response; make the cause explicit.
        if (c.error) tx.setStatus("error");
        // Answer with the response's status, which onError may not have set on `c.res` until now.
        return c.res;
      },
      () => {
        // The last matched route is the handler; an earlier one is a middleware pattern like "/*".
        const matched = c.req.matchedRoutes;
        const handler = matched.length > 0 ? matched[matched.length - 1].path : undefined;
        return handler && handler !== "/*" ? handler : undefined;
      },
    );
    // A streamed body is timed through the response traceServerRequest hands back: answer with that one.
    if (traced !== c.res) c.res = traced;
    // On Workers the isolate may end with the response; waitUntil keeps it until the error and the transaction are sent.
    if (c.error) {
      let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
      try {
        const ctx = c.executionCtx;
        waitUntil = (promise) => ctx.waitUntil(promise);
      } catch {
        // Node Hono has no executionCtx: nothing to hand it to
      }
      // A streamed body ends the transaction when it has been read: send once it has.
      if (waitUntil) waitUntil(ended.then(() => flushInBackground(2000)));
    }
  };
}

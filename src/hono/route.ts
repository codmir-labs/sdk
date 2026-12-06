/**
 * The route a Hono request matched, read from the request without importing `hono`. The helpers in `hono/route` are
 * not used: they exist from Hono 4.8 and the peer range starts at 4.0, so an import would fail on 4.0 to 4.7.
 */

/**
 * The pattern of the last route the request matched (`/users/:id`), as Hono has it, or `undefined` when nothing matched
 * or the pattern cannot be read. A middleware's pattern (`/*`) comes back too: each caller decides which patterns count
 * as no route, because the transaction name and the request log differ on a wildcard handler like `/assets/*`.
 */
export function matchedRoutePath(req: unknown): string | undefined {
  const fromMatched = read(() => {
    const matched = (req as { matchedRoutes?: unknown }).matchedRoutes;
    if (!Array.isArray(matched)) return undefined;
    // The last matched route is the handler; an earlier one is a middleware pattern.
    const path: unknown = matched.length > 0 ? matched[matched.length - 1]?.path : "";
    return typeof path === "string" ? path : undefined;
  });
  return fromMatched ?? read(() => {
    const routePath = (req as { routePath?: unknown }).routePath;
    return typeof routePath === "string" ? routePath : undefined;
  });
}

function read(get: () => string | undefined): string | undefined {
  try {
    return get();
  } catch {
    return undefined;
  }
}

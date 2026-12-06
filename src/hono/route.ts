/**
 * The route a Hono request matched, read from the request without importing `hono`. The helpers in `hono/route` are
 * not used: they exist from Hono 4.8 and the peer range starts at 4.0, so an import would fail on 4.0 to 4.7.
 */

/** The request's route pattern (`/users/:id`), or `undefined` when only a middleware pattern (`/*`) or nothing matched. */
export function matchedRoutePath(req: unknown): string | undefined {
  const fromMatched = read(() => {
    const matched = (req as { matchedRoutes?: unknown }).matchedRoutes;
    if (!Array.isArray(matched)) return undefined;
    // The last matched route is the handler; an earlier one is a middleware pattern.
    const path: unknown = matched.length > 0 ? matched[matched.length - 1]?.path : "";
    return typeof path === "string" ? path : undefined;
  });
  const path = fromMatched ?? read(() => {
    const routePath = (req as { routePath?: unknown }).routePath;
    return typeof routePath === "string" ? routePath : undefined;
  });
  // A pattern that ends in `*` is a middleware's: nothing more specific matched.
  return path && !path.endsWith("*") ? path : undefined;
}

function read(get: () => string | undefined): string | undefined {
  try {
    return get();
  } catch {
    return undefined;
  }
}

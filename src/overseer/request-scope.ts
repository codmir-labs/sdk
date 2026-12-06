/**
 * The request a server handler is serving, so an error captured inside it carries `request.url` (origin and
 * path) and `request.method`. Never the query string, a fragment, credentials, headers, cookies or a body.
 *
 * Browser-safe: this module imports nothing from Node. The storage is a strategy, like the tracing context's: the
 * default is a synchronous "current" slot, enough for `captureException` (which builds its event synchronously) when
 * the caller wraps it in `withRequestScope`; `installNodeTracingContext` (tracing/server.ts) swaps in AsyncLocalStorage,
 * so a capture anywhere in the handler's async tail sees its own request and never another's.
 *
 * The scope also holds the request's user, tags, extras, breadcrumbs, conversation id and session id, so `setUser`, `setTag`, `setTags`, `setExtra`, `addBreadcrumb`, `setConversationId` and `setSessionId`
 * inside a request never reach another one, and an event or transaction takes the process-wide state with the request's on
 * top. Where the scope does not survive an `await` (no `installNodeTracingContext`), a later write is outside it and is the
 * client's.
 */

import type { Breadcrumb, UserContext } from "./index";
import { maskPathSecrets } from "./url-scrub";

export interface RequestScope {
  /** Origin and path, or just the path when the origin is unknown. No query, no fragment, no credentials. */
  url: string;
  /** Upper-case HTTP method. */
  method: string;
  /**
   * Who this request is for. `undefined`: not known, so an event takes the client's own user. `null`: nobody, and an
   * event inside the request has no user, never the client's. `setUser` inside the request sets it; the client's is left alone.
   */
  user?: UserContext | null;
  /** The request's own tags, set by `setTag` and `setTags` inside it. They win over the process-wide tags, key by key. */
  tags?: Record<string, string>;
  /** The request's own group key, set by `setFingerprint` inside it. A capture context's key wins over it; it wins over the client's. */
  fingerprint?: string[];
  /** The request's own extras, set by `setExtra` inside it. They win over the process-wide extras, key by key. */
  extras?: Record<string, unknown>;
  /** The request's own breadcrumbs, at most the newest 20, which an event carries after the process-wide ones. */
  breadcrumbs?: Breadcrumb[];
  /** The request's conversation id, set by `setConversationId` inside it. `undefined`: not set, so the client's is used; `null`: none. */
  conversationId?: string | null;
  /** The request's session id, set by `setSessionId` inside it, read as `conversationId` is. A batch never carries it. */
  sessionId?: string | null;
  /** Set on a scope the server gave a request on its own (see `withOwnRequestScope`): the generation it belongs to, which `close` ends. */
  openedAt?: number;
  /** Brings `user` up to date at the moment an event is built (Express: `req.user` may have been set since the scope opened). Must not throw. */
  refreshUser?: () => void;
}

export interface RequestScopeStrategy {
  get(): RequestScope | undefined;
  run<T>(scope: RequestScope, fn: () => T): T;
}

/**
 * The AsyncLocalStorage that holds the requests: one per process, in a `Symbol.for` slot, because a bundler may load
 * this module more than once (Next.js: instrumentation and each route) and a scope opened by one copy must be seen by
 * the others. This module cannot import Node, so `installNodeTracingContext` hands the store over.
 */
interface RequestStore {
  getStore(): RequestScope | undefined;
  run<T>(scope: RequestScope, fn: () => T): T;
}
const STORE_SLOT = Symbol.for("codmir.request-scope.store");
const slots = globalThis as Record<symbol, RequestStore | undefined>;

/** Creates the process's request store on first use; every later call, from any copy of the module, keeps it. */
export function shareRequestScopeStore(create: () => RequestStore): void {
  if (!slots[STORE_SLOT]) slots[STORE_SLOT] = create();
}

/**
 * Installs the process's request store when none is installed yet, and says whether the process has one. Node 20.16+ and
 * 22.3+ hand `AsyncLocalStorage` over through `process.getBuiltinModule`, so this module imports nothing from Node; an
 * older Node or an edge runtime has none to give and the answer is false. Never throws.
 */
export function installRequestScopeStore(): boolean {
  if (slots[STORE_SLOT]) return true;
  try {
    const getBuiltinModule = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process?.getBuiltinModule;
    const hooks = getBuiltinModule?.("node:async_hooks") as { AsyncLocalStorage?: new () => RequestStore } | undefined;
    const Store = hooks?.AsyncLocalStorage;
    if (Store) shareRequestScopeStore(() => new Store());
  } catch {
    // no process.getBuiltinModule here
  }
  return !!slots[STORE_SLOT];
}

/** Whether the process has an async store, so a scope opened now is still there after an `await`. */
export function requestScopeSurvivesAwait(): boolean {
  return !!slots[STORE_SLOT];
}

/**
 * Set by `@codmir/sdk/nextjs` on a server: each request of the HTTP server then runs with a scope of its own (see
 * {@link withOwnRequestScope}), so a setter (`setUser`, `setTag`, `setTags`, `addBreadcrumb`, `setConversationId`,
 * `setSessionId`) inside a request the app did not wrap writes to that request, and two in flight never hand each
 * other's user to a later event. Outside any request a setter stays process-wide.
 */
const OPEN_ON_WRITE_SLOT = Symbol.for("codmir.request-scope.open-on-write");

/** The generation of opened scopes, in a slot like the store so every copy of this module agrees. `close` ends it. */
const GENERATION_SLOT = Symbol.for("codmir.request-scope.generation");
const generation = (): number => ((globalThis as Record<symbol, unknown>)[GENERATION_SLOT] as number | undefined) ?? 0;

/** Ends every scope a setter opened on its own: `close` and a second `init` start clean, as they do for the client's own state. */
export function retireOpenedScopes(): void {
  (globalThis as Record<symbol, unknown>)[GENERATION_SLOT] = generation() + 1;
}

/** From now on `withOwnRequestScope` gives its callback a scope of its own. */
export function openScopeOnWrite(): void {
  (globalThis as Record<symbol, unknown>)[OPEN_ON_WRITE_SLOT] = true;
}

/**
 * The scope a setter writes to: the request's, else undefined, and the setter writes the process-wide state, as it always
 * did. A setter outside any request (module top level, `register()`, a startup script, a timer) is the process's, so
 * every request that starts after it carries its value. Nothing here opens a scope with `enterWith`: that would run
 * outside a request too and no request would ever see it.
 */
export function scopeForWrite(): RequestScope | undefined {
  return getRequestScope();
}

/**
 * Runs `fn` as one request with an empty scope of its own, whatever the caller's async context held, when
 * `openScopeOnWrite` was called and the process has a request store; else `fn` runs as it is. A setter inside `fn` finds
 * the scope and writes to it, so it never reaches another request, and `close` retires it (`openedAt`). The scope is not
 * a request: it has no `url` and no `method`, so an event has no `request` for it.
 */
export function withOwnRequestScope<T>(fn: () => T): T {
  const store = slots[STORE_SLOT];
  if (!store || !(globalThis as Record<symbol, unknown>)[OPEN_ON_WRITE_SLOT]) return fn();
  return store.run({ url: "", method: "", openedAt: generation() }, fn);
}

let current: RequestScope | undefined;
const slotStrategy: RequestScopeStrategy = {
  get: () => slots[STORE_SLOT]?.getStore() ?? current,
  run(scope, fn) {
    const store = slots[STORE_SLOT];
    if (store) return store.run(scope, fn);
    const previous = current;
    current = scope;
    try {
      return fn();
    } finally {
      current = previous;
    }
  },
};

let strategy: RequestScopeStrategy = slotStrategy;

export function setRequestScopeStrategy(next: RequestScopeStrategy): void {
  strategy = next;
}

/** The scopes whose response has been sent. A set, so a copy of a scope (`{ ...scope }`) is a live request again. */
const ended = new WeakSet<RequestScope>();

/**
 * Ends a request's scope: once its response has been sent, code still running in its async context (a timer, a cache
 * refresher, a retry loop) is no longer that request, so `getRequestScope` answers undefined for it and an event it captures
 * carries the process-wide user and no request URL. Call it after the last thing that belongs to the request.
 */
export function endRequestScope(scope: RequestScope): void {
  ended.add(scope);
}

/** The request in scope, or undefined outside any request or after its response was sent. */
export function getRequestScope(): RequestScope | undefined {
  const scope = strategy.get();
  if (scope && ended.has(scope)) return undefined;
  return scope?.openedAt !== undefined && scope.openedAt !== generation() ? undefined : scope;
}

/** Runs `fn` with `scope` as the current request. */
export function withRequestScope<T>(scope: RequestScope, fn: () => T): T {
  return strategy.run(scope, fn);
}

const cutAtQuery = (s: string): string => s.split(/[?#]/)[0] ?? "";

/** A Host header is the caller's own text: take only a plain host[:port], never anything with a path or credentials. */
const plainHost = (host: string | null | undefined): string | null =>
  host && /^[A-Za-z0-9.-]+(:\d+)?$|^\[[0-9A-Fa-f:]+\](:\d+)?$/.test(host) ? host : null;
const plainProtocol = (protocol: string | null | undefined): "http" | "https" | null =>
  protocol === "https" || protocol === "http" ? protocol : null;

/**
 * A scope from a request URL, absolute (`https://h/p?q`, a fetch `Request`) or just a path (`/p?q`, Express's
 * `originalUrl`). `host` and `protocol` give the origin to a path-only URL. With `preferHost`, a usable `host` also
 * replaces the origin of an absolute URL (a self-hosted Next server fills `request.url` with `http://localhost:PORT`),
 * with `protocol` when it is usable and else the URL's own; with no usable `host` the URL's own origin stays.
 */
export function requestScopeFrom(input: {
  url: string;
  method: string;
  host?: string | null;
  protocol?: string | null;
  preferHost?: boolean;
}): RequestScope {
  const method = (input.method || "GET").toUpperCase();
  const host = plainHost(input.host);
  let url: string;
  try {
    const u = new URL(input.url);
    const own = plainProtocol(u.protocol.slice(0, -1));
    if (input.preferHost && host && own) url = `${plainProtocol(input.protocol) ?? own}://${host}${maskPathSecrets(u.pathname)}`;
    else url = `${u.origin === "null" ? `${u.protocol}//` : u.origin}${maskPathSecrets(u.pathname)}`;
  } catch {
    const path = maskPathSecrets(cutAtQuery(input.url) || "/");
    url = host ? `${plainProtocol(input.protocol) ?? "http"}://${host}${path.startsWith("/") ? path : `/${path}`}` : path;
  }
  return { url, method };
}

/**
 * The scope of the request a thrown error left, by the error object, so the error hook Next calls next
 * (`onRequestError`) can report it with the user and tags the route set. One map per process, in a `Symbol.for` slot,
 * because a bundler may load this module more than once. Nothing is kept alive: the key is weak.
 */
const THROWN_SLOT = Symbol.for("codmir.request-scope.thrown");
const thrownSlots = globalThis as Record<symbol, WeakMap<object, RequestScope> | undefined>;

/** Remembers `scope` for `error` when it is an object; a thrown primitive is not remembered. */
export function rememberThrownScope(error: unknown, scope: RequestScope): void {
  if (error === null || (typeof error !== "object" && typeof error !== "function")) return;
  (thrownSlots[THROWN_SLOT] ??= new WeakMap<object, RequestScope>()).set(error, scope);
}

/** The scope `rememberThrownScope` kept for this error object, if it left a wrapped request. */
export function thrownScopeOf(error: unknown): RequestScope | undefined {
  if (error === null || (typeof error !== "object" && typeof error !== "function")) return undefined;
  return thrownSlots[THROWN_SLOT]?.get(error);
}

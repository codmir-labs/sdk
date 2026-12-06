/**
 * A wrapped route reports the origin the error hook reports (the request's own Host and X-Forwarded-Proto, not the
 * `http://localhost:PORT` a self-hosted Next server puts in `request.url`), and an error it throws reaches the error hook
 * with the user and tags the route set.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureRequestError, captureRouterError, close, init, setUser } from "../index";
import { captureException, flush } from "../../overseer/index";
import { withCodmirTracing } from "../server";

const DSN = "https://ingest.example.test/api/v1/overseer";
let bodies: any[];
const events = () => bodies.flatMap((b) => (b.events ?? []).filter((w: any) => w.type === "error").map((w: any) => w.event));
let sampled: Array<string | undefined>;

beforeEach(() => {
  bodies = [];
  sampled = [];
  for (const name of ["VERCEL", "AWS_LAMBDA_FUNCTION_NAME", "NETLIFY", "K_SERVICE"]) vi.stubEnv(name, "");
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, req?: RequestInit) => {
      bodies.push(JSON.parse(String(req?.body ?? "{}")));
      return Promise.resolve(new Response('{"received":true}', { status: 200 }));
    }),
  );
  init({ dsn: DSN, clientKey: "osk_test", tracesSampler: (ctx: any) => (sampled.push(ctx.request?.url), 1) });
});
afterEach(() => {
  close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const req = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });
const routerRequest = { path: "/api/x", method: "GET", headers: { host: "shop.example" } };
const routeContext = { routerKind: "App Router", routePath: "/api/x", routeType: "route" } as any;

describe("the origin of a wrapped route", () => {
  it("the Host and X-Forwarded-Proto headers give the origin on the event, the transaction and the error hook", async () => {
    const handler = withCodmirTracing(
      async () => {
        captureException(new Error("inside"));
        return new Response("ok");
      },
      { route: "/api/x" },
    );
    const request = req("http://localhost:3000/api/x?token=1", { host: "shop.example", "x-forwarded-proto": "https" });
    await handler(request);
    captureRequestError(new Error("hook"), { routePath: "/api/x" }, request);
    await flush();
    expect(events().map((e) => e.request.url)).toEqual(["https://shop.example/api/x", "https://shop.example/api/x"]);
    // the transaction's request, which `tracesSampler` is given
    expect(sampled).toEqual(["https://shop.example/api/x"]);
  });

  it("without a Host header the URL's own origin stays", async () => {
    const handler = withCodmirTracing(async () => {
      captureException(new Error("inside"));
      return new Response("ok");
    });
    await handler(req("http://localhost:3000/api/x", { "x-forwarded-proto": "https" }));
    await flush();
    expect(events()[0].request.url).toBe("http://localhost:3000/api/x");
  });

  it.each(["evil.example/x", "user@evil.example", "evil.example?x=1", ""])("a Host of %j is ignored", async (host) => {
    const request = req("http://localhost:3000/api/x");
    request.headers.set("host", host);
    captureRequestError(new Error(`bad ${host}`), { routePath: "/api/x" }, request);
    await flush();
    expect(events()[0].request.url).toBe("http://localhost:3000/api/x");
  });

  it("without X-Forwarded-Proto the URL's own protocol stays", async () => {
    captureRequestError(new Error("a"), {}, req("https://localhost:3000/api/x", { host: "shop.example" }));
    captureRequestError(new Error("b"), {}, req("http://localhost:3000/api/x", { host: "shop.example" }));
    await flush();
    expect(events().map((e) => e.request.url)).toEqual(["https://shop.example/api/x", "http://shop.example/api/x"]);
  });
});

describe("the user of a route that threw", () => {
  const throwing = (id: string) =>
    withCodmirTracing(async () => {
      setUser({ id });
      throw Object.assign(new Error(`failed ${id}`), { digest: `d-${id}` });
    }, { route: "/api/x" });
  const thrownBy = async (handler: () => Promise<unknown>): Promise<any> => {
    try {
      await handler();
    } catch (err) {
      return err;
    }
  };

  it("captureRouterError sends the event with the user and the tags the route set", async () => {
    const handler = withCodmirTracing(async () => {
      setUser({ id: "thrower" });
      const { setTag } = await import("../index");
      setTag("cart", "7");
      throw new Error("boom");
    });
    const err = await thrownBy(() => handler(req("http://localhost:3000/api/x", { host: "shop.example" })));
    await captureRouterError(err, routerRequest, routeContext);
    await flush();
    expect(events()).toHaveLength(1);
    expect(events()[0].user?.id).toBe("thrower");
    expect(events()[0].tags).toMatchObject({ cart: "7", route: "/api/x" });
    expect(events()[0].request.url).toBe("http://shop.example/api/x");
  });

  it("the error hook keeps its own url, as for a rewritten route, and still takes the user the route set", async () => {
    const handler = withCodmirTracing(async () => {
      setUser({ id: "thrower" });
      throw new Error("rewritten");
    });
    const err = await thrownBy(() => handler(req("http://localhost:3000/api/internal", { host: "shop.example" })));
    await captureRouterError(err, routerRequest, routeContext);
    await flush();
    expect(events()).toHaveLength(1);
    expect(events()[0].user?.id).toBe("thrower");
    expect(events()[0].request.url).toBe("http://shop.example/api/x");
  });

  it("captureRequestError, with and without the request, sends the user too", async () => {
    const first = await thrownBy(() => throwing("thrower")(req("http://localhost:3000/api/x")));
    captureRequestError(first, { routePath: "/api/x" }, req("http://localhost:3000/api/x"));
    const second = await thrownBy(() => throwing("second")(req("http://localhost:3000/api/x")));
    captureRequestError(second, { routePath: "/api/x" });
    await flush();
    const byMessage = Object.fromEntries(events().map((e) => [e.message ?? e.exception?.values?.[0]?.value, e]));
    expect(byMessage["failed thrower"].user?.id).toBe("thrower");
    expect(byMessage["failed second"].user?.id).toBe("second");
    expect(byMessage["failed second"].tags.digest).toBe("d-second");
  });

  it("an error that never passed through a wrapped route has no user", async () => {
    await captureRouterError(new Error("elsewhere"), routerRequest, routeContext);
    await flush();
    expect(events()).toHaveLength(1);
    expect(events()[0].user ?? null).toBeNull();
  });

  it("two concurrent requests each arrive with their own user, once", async () => {
    const gate = new Promise<void>((resolve) => setTimeout(resolve, 10));
    const slow = (id: string) =>
      withCodmirTracing(async () => {
        setUser({ id });
        await gate;
        throw new Error(`failed ${id}`);
      });
    const [a, b] = await Promise.all([
      thrownBy(() => slow("alice")(req("http://localhost:3000/api/x"))),
      thrownBy(() => slow("bob")(req("http://localhost:3000/api/x"))),
    ]);
    await captureRouterError(b, routerRequest, routeContext);
    await captureRouterError(a, routerRequest, routeContext);
    await captureRouterError(a, routerRequest, routeContext);
    await flush();
    expect(events()).toHaveLength(2);
    const users = Object.fromEntries(events().map((e) => [e.exception?.values?.[0]?.value ?? e.message, e.user?.id]));
    expect(users).toEqual({ "failed alice": "alice", "failed bob": "bob" });
  });

  it("a thrown string works as before", async () => {
    const handler = withCodmirTracing(async () => {
      setUser({ id: "lost" });
      throw "plain";
    });
    const err = await thrownBy(() => handler(req("http://localhost:3000/api/x")));
    await captureRouterError(err, routerRequest, routeContext);
    await flush();
    expect(events()).toHaveLength(1);
    expect(events()[0].user ?? null).toBeNull();
  });
});

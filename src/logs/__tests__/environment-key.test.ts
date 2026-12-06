import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { close as closeOverseer, getClient, init } from "../../overseer/index";
import { findingEvent } from "../cloud";
import { createLogMonitor } from "../monitor";
import type { CloudOptions, Finding, LogMonitor } from "../types";

const T0 = Date.UTC(2026, 10, 24, 9, 0, 0);
const KEY = "error|payment failed for order #";

const finding = (): Finding =>
  ({
    id: "f1",
    key: KEY,
    kind: "line",
    level: "error",
    judgement: "new",
    title: "payment failed for order #",
    sample: "payment failed for order 8812",
    hits: 1,
    total: 1,
    counts: [1],
    releases: [],
    firstSeen: T0,
    lastSeen: T0,
  }) as unknown as Finding;

describe("findingEvent", () => {
  it("appends a non-production environment to the fingerprint and sets it on the event", () => {
    const e = findingEvent(finding(), { environment: "staging" });
    expect(e.fingerprint).toEqual(["codmir-logs", KEY, "staging"]);
    expect(e.environment).toBe("staging");
  });

  it("keeps the two-element key for production and for no environment", () => {
    for (const environment of ["production", undefined, ""]) {
      const e = findingEvent(finding(), { environment });
      expect(e.fingerprint).toEqual(["codmir-logs", KEY]);
    }
    expect(findingEvent(finding(), { environment: "production" }).environment).toBeUndefined();
  });

  it("cuts a long environment to 32 characters", () => {
    const long = "pr preview for the checkout redesign, number seven";
    const e = findingEvent(finding(), { environment: long });
    expect(e.fingerprint).toEqual(["codmir-logs", KEY, long.slice(0, 32)]);
    expect(e.environment).toBe(long.slice(0, 32));
  });
});

describe("the log monitor", () => {
  let server: Server;
  let url = "";
  let events: Array<{ event: Record<string, any>; group: Record<string, any> }> = [];
  let monitors: LogMonitor[] = [];

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    events = [];
    server = createServer((req: IncomingMessage, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        try {
          events.push(...(JSON.parse(raw) as { events: typeof events }).events);
        } catch {
          // not JSON
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/overseer`;
  });

  afterEach(async () => {
    for (const m of monitors) await m.stop();
    monitors = [];
    closeOverseer();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    });
  });

  const run = async (cloud: CloudOptions | true): Promise<void> => {
    const m = createLogMonitor({ release: "1.2.3", cloud });
    monitors.push(m);
    m.record({ level: "error", message: "payment failed for order 8812" });
    await m.flush();
  };

  it("sends the cloud.environment option in the key and on the event", async () => {
    await run({ apiKey: "osk_testkey0123456789", dsn: url, environment: "staging" });
    expect(events).toHaveLength(1);
    expect(events[0].event.fingerprint).toEqual(["codmir-logs", KEY, "staging"]);
    expect(events[0].group.fingerprint).toEqual(["codmir-logs", KEY, "staging"]);
    expect(events[0].event.environment).toBe("staging");
  });

  it("keeps the plain key for production", async () => {
    await run({ apiKey: "osk_testkey0123456789", dsn: url, environment: "production" });
    expect(events[0].event.fingerprint).toEqual(["codmir-logs", KEY]);
  });

  it("takes the environment of the shared client", async () => {
    init({ clientKey: "osk_testkey0123456789", dsn: url, environment: "staging", release: "1.2.3" });
    await run(true);
    expect(events).toHaveLength(1);
    expect(events[0].event.fingerprint).toEqual(["codmir-logs", KEY, "staging"]);
    expect(events[0].event.environment).toBe("staging");
  });

  it("keeps the two-element key when nothing is set or detected, though the client reports development", async () => {
    for (const name of ["CODMIR_ENVIRONMENT", "VERCEL_ENV", "NODE_ENV"]) vi.stubEnv(name, "");
    init({ clientKey: "osk_testkey0123456789", dsn: url, release: "1.2.3" });
    expect(getClient()?.getEnvironment()).toBe("development");
    await run(true);
    expect(events).toHaveLength(1);
    expect(events[0].event.fingerprint).toEqual(["codmir-logs", KEY]);
    expect(events[0].group.fingerprint).toEqual(["codmir-logs", KEY]);
  });

  it("keeps the two-element key for a standalone cloud when nothing is set or detected", async () => {
    for (const name of ["CODMIR_ENVIRONMENT", "VERCEL_ENV", "NODE_ENV"]) vi.stubEnv(name, "");
    await run({ apiKey: "osk_testkey0123456789", dsn: url });
    expect(events).toHaveLength(1);
    expect(events[0].event.fingerprint).toEqual(["codmir-logs", KEY]);
    expect(events[0].group.fingerprint).toEqual(["codmir-logs", KEY]);
    // The sending client stamps its own default on the wire event; the key is what groups findings.
  });

  it("keys a standalone cloud by the environment it detects", async () => {
    for (const name of ["CODMIR_ENVIRONMENT", "VERCEL_ENV"]) vi.stubEnv(name, "");
    vi.stubEnv("NODE_ENV", "staging");
    await run({ apiKey: "osk_testkey0123456789", dsn: url });
    expect(events).toHaveLength(1);
    expect(events[0].event.fingerprint).toEqual(["codmir-logs", KEY, "staging"]);
    expect(events[0].group.fingerprint).toEqual(["codmir-logs", KEY, "staging"]);
    expect(events[0].event.environment).toBe("staging");
  });
});

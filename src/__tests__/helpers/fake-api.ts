/** Stands in for the API: records what the client sends and answers from a queue, one answer for each request. */
import { vi } from "vitest";
import { CodmirClient } from "../../client";
import type { CodmirClientConfig } from "../../types";

export interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** The parsed JSON body, `undefined` when the request had none. */
  body: unknown;
}

export interface Answer {
  status?: number;
  /** Sent as JSON. */
  json?: unknown;
  /** Sent as it is, instead of `json`. */
  text?: string;
  headers?: Record<string, string>;
  /** `fetch` rejects with this instead of answering. */
  fails?: Error;
}

let queue: Answer[] = [];
let unexpected: string[] = [];

/** Queues the answers and returns the list the requests are recorded in. */
export function fakeApi(...answers: Answer[]): Call[] {
  queue = [...answers];
  unexpected = [];
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({
      method,
      url: String(url),
      headers: { ...(init.headers as Record<string, string>) },
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    });
    const answer = queue.shift();
    if (!answer) {
      unexpected.push(`${method} ${url}`);
      throw new Error(`nobody queued an answer for ${method} ${url}`);
    }
    if (answer.fails) throw answer.fails;
    return new Response(answer.text ?? JSON.stringify(answer.json), { status: answer.status ?? 200, headers: answer.headers });
  });
  return calls;
}

/** For `afterEach`. The client turns a throwing `fetch` into its own error, so a request too many is told here again. */
export function endFakeApi(): void {
  vi.unstubAllGlobals();
  const left = queue.length;
  const extra = unexpected;
  queue = [];
  unexpected = [];
  if (extra.length > 0) throw new Error(`requests nobody queued an answer for: ${extra.join(", ")}`);
  if (left > 0) throw new Error(`${left} queued answers were not asked for`);
}

export const newClient = (config: CodmirClientConfig = {}) => new CodmirClient({ apiKey: "test-key", ...config });

/** Method and address of each request, as one line. */
export const lines = (calls: Call[]): string[] => calls.map((call) => `${call.method} ${call.url}`);

/** What a promise was rejected with; fails when it was not. */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  let value: unknown;
  try {
    value = await promise;
  } catch (error) {
    return error;
  }
  throw new Error(`expected a rejection, got ${JSON.stringify(value)}`);
}

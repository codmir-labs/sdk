/** Every shape in which the API refuses a request becomes a code, a sentence and the details. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodmirApiError } from "../api-error";
import { PROJECT_ID } from "./helpers/api-answers";
import { endFakeApi, fakeApi, newClient, rejection, type Answer } from "./helpers/fake-api";

afterEach(endFakeApi);

interface Row {
  name: string;
  answer: Answer;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

const wrapped = (code: string, message: string) => ({ error: { code, message, requestId: "req_1" } });
const requestId = "req_1";

const ROWS: Row[] = [
  { name: "an object with HTTP_404", answer: { status: 404, json: wrapped("HTTP_404", "Project not found") }, code: "NOT_FOUND", message: "Project not found", details: { requestId } },
  { name: "a sentence", answer: { status: 404, json: { error: "Project not found" } }, code: "NOT_FOUND", message: "Project not found" },
  {
    name: "an object with a code of its own",
    answer: { status: 503, json: wrapped("SERVICE_UNAVAILABLE", "The database is unavailable, try again") },
    code: "SERVICE_UNAVAILABLE",
    message: "The database is unavailable, try again",
    details: { requestId },
  },
  {
    name: "a packed validation answer",
    answer: { status: 400, json: wrapped("HTTP_400", '{"error":"VALIDATION_ERROR","details":{"dueDate":["Invalid datetime"]}}') },
    code: "VALIDATION_ERROR",
    message: "dueDate: Invalid datetime",
    details: { requestId, dueDate: ["Invalid datetime"] },
  },
  {
    name: "a packed answer with details as text",
    answer: { status: 400, json: wrapped("HTTP_400", '{"error":"INVALID_LABELS","details":"Label x is unknown"}') },
    code: "INVALID_LABELS",
    message: "Label x is unknown",
    details: { requestId },
  },
  {
    name: "a packed sentence with more fields",
    answer: { status: 403, json: wrapped("HTTP_403", '{"error":"API access requires Pro or higher plan","upgradeTier":"Pro","feature":"api_access"}') },
    code: "FORBIDDEN",
    message: "API access requires Pro or higher plan",
    details: { requestId, upgradeTier: "Pro", feature: "api_access" },
  },
  { name: "a key that may only read", answer: { status: 403, json: { error: "insufficient_scope" } }, code: "insufficient_scope", message: "This API key may only read. Use a key with write access." },
  { name: "one word", answer: { status: 403, json: { error: "api_key_route_not_allowed" } }, code: "api_key_route_not_allowed", message: "api_key_route_not_allowed" },
  {
    name: "one word, a message and more fields",
    answer: { status: 409, json: { error: "ticket_key_ambiguous", message: "T-5 names 2 tickets you can open", candidates: [{ id: "a" }, { id: "b" }] } },
    code: "ticket_key_ambiguous",
    message: "T-5 names 2 tickets you can open",
    details: { candidates: [{ id: "a" }, { id: "b" }] },
  },
  {
    name: "a limit with Retry-After",
    answer: { status: 429, json: { error: "API call limit reached (100 per day on your plan). Try again later." }, headers: { "Retry-After": "60" } },
    code: "RATE_LIMITED",
    message: "API call limit reached (100 per day on your plan). Try again later.",
    details: { retryAfterSec: 60 },
  },
  {
    name: "a limit with its numbers in the body",
    answer: { status: 429, json: { error: "Too many calls", code: "api_key_rate_limited", limit: 1000, windowSec: 3600, retryAfterSec: 12 }, headers: { "Retry-After": "60" } },
    code: "api_key_rate_limited",
    message: "Too many calls",
    details: { limit: 1000, windowSec: 3600, retryAfterSec: 12 },
  },
  { name: "a body that is not JSON", answer: { status: 500, text: "<html>oops</html>" }, code: "API_ERROR", message: "HTTP 500" },
  { name: "null", answer: { status: 500, text: "null" }, code: "API_ERROR", message: "HTTP 500" },
  { name: "an empty body", answer: { status: 500, text: "" }, code: "API_ERROR", message: "HTTP 500" },
  // Not from the table of shapes, but what its rules say.
  { name: "no `error` at all", answer: { status: 418, json: { code: "TEAPOT", message: "No coffee", details: { pot: 1 } } }, code: "TEAPOT", message: "No coffee", details: { pot: 1 } },
  { name: "an object without a message, and one beside it", answer: { status: 500, json: { error: { code: "OOPS" }, message: "Broken" } }, code: "OOPS", message: "Broken" },
  { name: "a packed message inside a packed message", answer: { status: 400, json: wrapped("HTTP_400", '{"message":"{\\"error\\":\\"x_y\\"}"}') }, code: "VALIDATION_ERROR", message: '{"error":"x_y"}', details: { requestId } },
  { name: "a message with a brace that is no JSON", answer: { status: 400, json: { error: "{oops" } }, code: "VALIDATION_ERROR", message: "{oops" },
  { name: "details as text beside a message", answer: { status: 400, json: { message: "Bad", details: "more" } }, code: "VALIDATION_ERROR", message: "Bad", details: { details: "more" } },
  { name: "a Retry-After that is a date", answer: { status: 429, json: { error: "Slow down" }, headers: { "Retry-After": "Tue, 22 Dec 2026 00:00:00 GMT" } }, code: "RATE_LIMITED", message: "Slow down" },
];

describe("an answer that refuses the request", () => {
  it.each(ROWS.map((row) => [row.name, row] as const))("%s", async (_name, { answer, code, message, details }) => {
    fakeApi(answer);
    const error = (await rejection(newClient().getProject(PROJECT_ID))) as CodmirApiError;
    expect(error).toBeInstanceOf(CodmirApiError);
    expect({ code: error.code, message: error.message, statusCode: error.statusCode }).toEqual({ code, message, statusCode: answer.status });
    expect(error.details).toEqual(details);
  });

  it.each([
    [400, "VALIDATION_ERROR"],
    [401, "UNAUTHORIZED"],
    [403, "FORBIDDEN"],
    [404, "NOT_FOUND"],
    [409, "CONFLICT"],
    [422, "VALIDATION_ERROR"],
    [429, "RATE_LIMITED"],
    [502, "API_ERROR"],
  ])("%i without a code of its own is %s", async (status, code) => {
    fakeApi({ status, json: wrapped(`HTTP_${status}`, "No") });
    expect(await rejection(newClient().getProject(PROJECT_ID))).toMatchObject({ code, statusCode: status, message: "No" });
  });
});

describe("no usable answer", () => {
  it("a 200 that is a web page", async () => {
    fakeApi({ text: "<!doctype html>" });
    expect(await rejection(newClient().getProject(PROJECT_ID))).toMatchObject({
      name: "CodmirApiError",
      code: "INVALID_RESPONSE",
      message: "The API answered with something that is not JSON",
      statusCode: 200,
    });
  });

  it.each([{}, null, "text", { data: null }])("a 200 without data: %j", async (json) => {
    fakeApi({ json });
    expect(await rejection(newClient().getProject(PROJECT_ID))).toMatchObject({
      name: "CodmirApiError",
      code: "INVALID_RESPONSE",
      message: "The API answered without the expected data",
    });
  });

  it("a timeout", async () => {
    vi.stubGlobal(
      "fetch",
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))),
    );
    expect(await rejection(newClient({ timeout: 5 }).getProject(PROJECT_ID))).toMatchObject({ code: "TIMEOUT", statusCode: 408, message: "Request timed out" });
  });

  it("a failed connection", async () => {
    fakeApi({ fails: new TypeError("fetch failed") });
    const error = (await rejection(newClient().getProject(PROJECT_ID))) as CodmirApiError;
    expect(error).toMatchObject({ name: "CodmirApiError", code: "NETWORK_ERROR", message: "fetch failed" });
    expect(error.statusCode).toBeUndefined();
  });

  it("a connection that breaks while the answer is read", async () => {
    vi.stubGlobal("fetch", async () => ({ ok: true, status: 200, json: () => Promise.reject(new TypeError("terminated")) }));
    expect(await rejection(newClient().getProject(PROJECT_ID))).toMatchObject({ code: "NETWORK_ERROR", message: "terminated" });
  });
});

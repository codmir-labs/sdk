// Turns the body of a refused request into the parts of a `CodmirApiError`. The API has more than one shape for it.
// Import nothing here: the API client loads this file, and a bundle that uses the client carries what it imports.

export interface ApiErrorParts {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

type Fields = Record<string, unknown>;

/** What one error object says, before the status fills the gaps. */
interface Words {
  code?: string;
  message?: string;
  rest: Fields;
}

/** The code when the body has none, or only `HTTP_<status>`. */
function codeOf(status: number): string {
  switch (status) {
    case 400:
    case 422:
      return "VALIDATION_ERROR";
    case 401:
      return "UNAUTHORIZED";
    case 403:
      return "FORBIDDEN";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "CONFLICT";
    case 429:
      return "RATE_LIMITED";
    default:
      return "API_ERROR";
  }
}

const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** `field: text` for the first field that has a list of texts, as a validation answer lists them. */
function firstOfLists(details: Fields): string | undefined {
  for (const [field, list] of Object.entries(details)) {
    const first = Array.isArray(list) ? text(list[0]) : undefined;
    if (first) return `${field}: ${first}`;
  }
  return undefined;
}

function read(body: Fields): Words {
  const { error } = body;
  const source = isFields(error) ? error : body;
  const label = text(error);

  let code = text(source.code);
  // One word with underscores is a code; anything else in `error` is a sentence.
  if (!code && label && /^[a-z0-9]+(?:_[a-z0-9]+)+$/i.test(label)) code = label;
  if (code && /^HTTP_\d+$/.test(code)) code = undefined;

  const { details } = source;
  const listed = isFields(details) ? details : undefined;
  const own = text(source.message);
  const message = own ?? text(details) ?? (listed && firstOfLists(listed)) ?? label ?? text(body.message);

  // Every field that is not one of the words above. `details` as text stays only when `message` said something else.
  const rest: Fields = { ...source };
  delete rest.code;
  delete rest.message;
  if (source === body) delete rest.error;
  if (listed || details == null || message === details) delete rest.details;
  return { code, message, rest: { ...rest, ...listed } };
}

/** The object a message holds when the message is JSON itself: the API packs some of its refusals that way. */
function packed(message: string | undefined): Fields | undefined {
  if (!message?.trimStart().startsWith("{")) return undefined;
  try {
    const value: unknown = JSON.parse(message);
    return isFields(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** `body` is the parsed body (`undefined` when it was not JSON), `retryAfter` the `Retry-After` header or null. */
export function readApiError(status: number, body: unknown, retryAfter: string | null): ApiErrorParts {
  let words: Words = isFields(body) ? read(body) : { rest: {} };
  const inside = packed(words.message);
  if (inside) {
    const inner = read(inside);
    words = { code: inner.code ?? words.code, message: inner.message, rest: { ...words.rest, ...inner.rest } };
  }

  const code = words.code ?? codeOf(status);
  let message = words.message ?? `HTTP ${status}`;
  if (code === "insufficient_scope" && message === code) message = "This API key may only read. Use a key with write access.";

  const details = words.rest;
  if (details.retryAfterSec === undefined && retryAfter && /^\d+$/.test(retryAfter.trim())) details.retryAfterSec = Number(retryAfter);
  return Object.keys(details).length > 0 ? { code, message, details } : { code, message };
}

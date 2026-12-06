/**
 * A URL as an event field keeps its origin and path and nothing after them. A query string or fragment can hold
 * `access_token=`, a reset code or an OAuth `#access_token=`, and a breadcrumb or transaction would carry it with every error.
 * The one exception is a route fragment (`#/settings`, `#!/users/42`): a hash router keeps its page there, so it stays, cut
 * at its own `?`, at its first `=` or `&` (a router can rewrite `#access_token=…` into `#/access_token=…`) and at a second `#`.
 * Every other fragment goes. Browser-safe: no Node import. Same rule as the request scope's `requestScopeFrom`.
 */

/** The longest string `scrubUrl` returns; a longer result is cut here. */
export const MAX_URL_LENGTH = 1024;

const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;

const TRAILING = ".,;:!)]}";

const clip = (s: string): string => (s.length > MAX_URL_LENGTH ? s.slice(0, MAX_URL_LENGTH) : s);

const MASKED = /^\[(?:secret|token|jwt|email|ip|id|uuid|hex|num|cookie|redacted)\]$/;
const JWT = /^eyJ[\w-]{5,}\.[\w-]{5,}(?:\.[\w-]*)?$/;
const HEX_LONG = /^[0-9a-fA-F]{21,}$/;
const RANDOM_RUN = /^[A-Za-z0-9_+=-]{25,}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A segment after one of these names a one-time link's code: `/reset/<code>`, `/invite/<code>`. */
const ONE_TIME = new Set([
  "reset", "reset-password", "password-reset", "invite", "invites", "invitation", "invitations", "token", "tokens",
  "verify", "verify-email", "confirm", "activate", "magic", "magic-link", "unsubscribe",
]);

const decoded = (seg: string): string => {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
};

/** The shape rules, on a decoded segment: the placeholder it becomes, or `undefined`. */
function shapeOf(seg: string): string | undefined {
  if (JWT.test(seg)) return "[jwt]";
  if (HEX_LONG.test(seg)) return "[hex]";
  if (RANDOM_RUN.test(seg) && /\d/.test(seg) && /[a-z]/.test(seg) && /[A-Z]/.test(seg)) return "[secret]";
  return undefined;
}

/**
 * Cuts the path parameter of each segment of a URL path (from its first semicolon to the end of the segment: `/cart;jsessionid=…` is `/cart`,
 * `/a;v=1/b` is `/a/b`), then masks the secret-shaped segments (the text between slashes, judged whole, decoded first): a JWT is `[jwt]`,
 * 21 or more hex digits `[hex]`, a random-looking run (25 or more of `A-Za-z0-9_-+=` with a digit, a lower and an upper case
 * letter) `[secret]`, and the segment after a one-time-link word (`/reset/`, `/invite/`, `/verify/`, `/magic/`, …) `[token]` when it is a
 * UUID, holds a digit or is 16 or more characters long. Every other byte stays, so `/users/42`, `/docs/getting-started`, `/projects/<uuid>`,
 * `main.3f9a8b7c6d5e4f3a2b1c.js` and an already masked placeholder are kept, and masking twice changes nothing. The same words as the log text's.
 */
export function maskPathSecrets(path: string): string {
  let after = false;
  return path
    .split("/")
    .map((whole) => {
      // A path parameter (`;jsessionid=…`, `;v=1`) runs from the first semicolon to the end of its segment, and is cut like a query.
      const semi = whole.indexOf(";");
      const raw = semi < 0 ? whole : whole.slice(0, semi);
      const seg = decoded(raw);
      const wasAfter = after;
      after = ONE_TIME.has(seg.toLowerCase());
      if (MASKED.test(seg)) return raw;
      const shape = shapeOf(seg);
      if (shape) return shape;
      return wasAfter && (UUID.test(seg) || /\d/.test(seg) || seg.length >= 16) ? "[token]" : raw;
    })
    .join("/");
}

/** `maskPathSecrets` for the path of a whole, possibly unparseable URL: what comes before the path (`scheme://host`) stays. */
function maskUrlPath(text: string): string {
  const m = /^((?:[A-Za-z][A-Za-z0-9+.-]*:)?[/\\]{2}[^/\\]*)([^]*)$/.exec(text);
  return m ? m[1] + maskPathSecrets(m[2]!) : maskPathSecrets(text);
}

/**
 * The route a fragment holds: `#/a/b` or `#!/a/b` cut at its first `?`, `=`, `&` or second `#`, else "". A key=value pair is no page: `#/access_token=abc&x=1` is
 * `#/access_token`, `#/search/q=shoes` is `#/search/q`, `#!/users/42?tab=keys` is `#!/users/42`. Anything else
 * (`#access_token=…`, `#id_token=…`, `#section-2`) is not a route and is dropped. Its segments are masked like a path's (`maskPathSecrets`): `#/reset/<token>` is `#/reset/[token]`.
 */
export function routeFragment(hash: string): string {
  if (!/^#!?\//.test(hash)) return "";
  const end = hash.slice(1).search(/[?#=&]/);
  const route = end < 0 ? hash : hash.slice(0, end + 1);
  const prefix = route.startsWith("#!") ? "#!" : "#";
  return prefix + maskPathSecrets(route.slice(prefix.length));
}

/** The text from the first `#` on, or "". */
const fragmentOf = (s: string): string => {
  const i = s.indexOf("#");
  return i < 0 ? "" : s.slice(i);
};

/** The text up to the first `?` or `#`, without a `userinfo@` after a leading `//` (or `scheme://`). */
function cut(s: string): string {
  const head = s.split(/[?#]/)[0] ?? "";
  return head.replace(/^((?:[A-Za-z][A-Za-z0-9+.-]*:)?[/\\]{2})[^/\\]*@/, "$1");
}

/**
 * What a URL is: origin and path of a hierarchical one, its secret-shaped path segments masked (`maskPathSecrets`) (credentials and query dropped; a fragment dropped unless it is a route, see `routeFragment`), a relative URL keeps
 * its path. A `data:` URL keeps its media type and the size of its payload, `blob:` the scrubbed URL inside it, `about:`
 * its path, and any other scheme without `//` (`javascript:`, `mailto:`) only the scheme, since the rest can be code or an address.
 * With `base` (the page's own address) a relative or protocol-relative URL is resolved first, so `?page=2` or `../x` still
 * names a path. Input that cannot be parsed is cut at the first `?` or `#`, and loses a `userinfo@` after `//`. Surrounding
 * whitespace is ignored, the result is at most `MAX_URL_LENGTH` characters, and a non-string (a `URL` object, `null`,
 * `undefined`) is stringified or becomes "".
 */
export function scrubUrl(raw: unknown, base?: string): string {
  if (raw === null || raw === undefined) return "";
  const text = (typeof raw === "string" ? raw : String(raw)).trim();
  const scheme = SCHEME.exec(text)?.[1];
  if (scheme === undefined) return clip(relative(text, base));
  const name = scheme.toLowerCase();
  const rest = text.slice(scheme.length + 1);
  if (name === "data") {
    const comma = rest.indexOf(",");
    return clip(comma < 0 ? `data:[${rest.length} bytes]` : `data:${rest.slice(0, comma)},[${rest.length - comma - 1} bytes]`);
  }
  if (name === "blob") return clip(`blob:${/^blob:/i.test(rest) ? "" : scrubUrl(rest)}`);
  if (name === "about") return clip(`about:${cut(rest)}`);
  if (!rest.startsWith("//")) return `${name}:`;
  try {
    const u = new URL(text);
    return clip(`${u.origin === "null" ? `${u.protocol}//` : u.origin}${maskPathSecrets(u.pathname)}${routeFragment(u.hash)}`);
  } catch {
    return clip(maskUrlPath(cut(text)) + routeFragment(fragmentOf(text)));
  }
}

function relative(text: string, base: string | undefined): string {
  if (base) {
    try {
      const u = new URL(text, base);
      return `${u.origin === "null" ? `${u.protocol}//` : u.origin}${maskPathSecrets(u.pathname)}${routeFragment(u.hash)}`;
    } catch {
      // fall through to the cut
    }
  }
  return maskUrlPath(cut(text)) + routeFragment(fragmentOf(text));
}

/**
 * Replaces every URL in free text (an error message, say) by its `scrubUrl` form: the run of characters from `//`, with
 * the scheme before it when there is one. The rest of the text stays. One pass, linear in the text.
 */
export function scrubUrlsIn(text: string): string {
  let out = "";
  let last = 0;
  for (const m of text.matchAll(/\/\/[^\s"'<>]*/g)) {
    let start = m.index;
    if (text[start - 1] === ":") {
      let i = start - 1;
      while (i > last && /[A-Za-z0-9+.-]/.test(text[i - 1]!)) i--;
      while (i < start - 1 && !/[A-Za-z]/.test(text[i]!)) i++;
      if (i < start - 1) start = i;
    }
    const url = text.slice(start, m.index + m[0].length);
    // Trailing punctuation belongs to the sentence, not the URL; a backward loop, since a regex here backtracks quadratically.
    let end = url.length;
    while (end > 0 && TRAILING.includes(url[end - 1]!)) end--;
    out += text.slice(last, start) + scrubUrl(url.slice(0, end)) + url.slice(end);
    last = m.index + m[0].length;
  }
  return out + text.slice(last);
}

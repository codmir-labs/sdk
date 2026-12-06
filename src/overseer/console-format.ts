/**
 * The text of one `console.error(...)` call as a console prints it: `%s %d %i %f %o %O %j %c` in a leading format
 * string are filled from the arguments that follow, and an object is written as JSON, not `[object Object]`. Only
 * what `captureConsoleErrors` sends; the console breadcrumb keeps `consoleText`.
 */

/** The text of one call is cut to this many characters. */
export const MAX_CONSOLE_TEXT = 2000;
/** One object argument is cut to this many characters of JSON. */
const MAX_OBJECT_TEXT = 500;

/** `true` for an `Error`, also one made in another realm (an iframe, a worker) whose `instanceof` fails. */
export function isErrorValue(value: unknown): value is Error {
  if (value instanceof Error) return true;
  if (value === null || typeof value !== "object") return false;
  try {
    return Object.prototype.toString.call(value) === "[object Error]";
  } catch {
    return false;
  }
}

function bounded(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** An object as JSON of at most `MAX_OBJECT_TEXT` characters; a cycle reads `[Circular]`, a value that can not be written `[unprintable]`. */
function json(value: unknown): string {
  try {
    const seen = new WeakSet<object>();
    const text = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "bigint") return `${item}n`;
      if (typeof item === "function") return `[Function ${item.name || "anonymous"}]`;
      if (typeof item === "symbol") return item.toString();
      if (item !== null && typeof item === "object") {
        if (seen.has(item)) return "[Circular]";
        seen.add(item);
      }
      return item;
    });
    return bounded(text ?? String(value), MAX_OBJECT_TEXT);
  } catch {
    return "[unprintable]";
  }
}

/** One argument on its own: an object as JSON, an error as `name: message`, anything else by `String`. */
function plain(arg: unknown): string {
  try {
    if (typeof arg === "string") return arg;
    if (isErrorValue(arg)) return `${arg.name}: ${arg.message}`;
    if (arg !== null && typeof arg === "object") return json(arg);
    if (typeof arg === "function") return `[Function ${arg.name || "anonymous"}]`;
    if (typeof arg === "bigint") return `${arg}n`;
    return String(arg);
  } catch {
    return "[unprintable]";
  }
}

function number(arg: unknown, whole: boolean): string {
  if (typeof arg === "symbol") return "NaN";
  if (typeof arg === "bigint") return `${arg}n`;
  try {
    const n = whole ? parseInt(String(arg), 10) : parseFloat(String(arg));
    return String(n);
  } catch {
    return "NaN";
  }
}

/** The text of the arguments of one `console.error` call, at most `MAX_CONSOLE_TEXT` characters; it never throws. */
export function consoleCallText(args: readonly unknown[]): string {
  let rest = 0;
  let out = "";
  const [first] = args;
  if (typeof first === "string" && args.length > 1 && first.includes("%")) {
    rest = 1;
    out = first.replace(/%([sdifoOjc%])/g, (token, spec: string) => {
      if (spec === "%") return "%";
      if (rest >= args.length) return token;
      const arg = args[rest++];
      switch (spec) {
        case "c":
          return "";
        case "d":
        case "i":
          return number(arg, spec === "i");
        case "f":
          return number(arg, false);
        case "s":
          return typeof arg === "string" ? arg : plain(arg);
        default:
          return spec === "j" || (arg !== null && typeof arg === "object") ? json(arg) : plain(arg);
      }
    });
  }
  const parts = rest ? [out] : [];
  for (; rest < args.length; rest++) parts.push(plain(args[rest]));
  return bounded(parts.join(" "), MAX_CONSOLE_TEXT);
}

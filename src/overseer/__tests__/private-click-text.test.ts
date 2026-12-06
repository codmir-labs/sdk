// @vitest-environment jsdom
/**
 * A click breadcrumb sends no text for an element under a privacy marker session replay honours (the defaults, the
 * app's own selectors, `maskAllText`), and the text it does send is scrubbed.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { close, captureException, flush, init } from "../index";
import { installBrowserBreadcrumbs } from "../browser-breadcrumbs";
import { setClickPrivacy } from "../click-privacy";
import { redact, redactSecrets } from "../../logs/redact";
import { ReplayRecorder } from "../../replay";
import type { ReplayPrivacyConfig } from "../../replay/privacy";
import type { Stop } from "../lifecycle";

type Crumb = { category: string; message: string; data?: Record<string, unknown> };

let bodies: Array<{ events: Array<{ type: string; event: { breadcrumbs: Crumb[] } }> }> = [];
let rawBodies: string[] = [];
let stop: Stop | undefined;

beforeEach(() => {
  bodies = [];
  rawBodies = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (String(url).includes("ingest")) {
        rawBodies.push(String(init.body));
        bodies.push(JSON.parse(String(init.body)));
      }
      return new Response("{}", { status: 200 });
    }),
  );
  init({ dsn: "https://ingest.example.test/api/overseer", clientKey: "osk_test" });
  stop = installBrowserBreadcrumbs({ trackRequests: false, trackNavigation: false, trackConsole: false });
});

afterEach(() => {
  window.sessionStorage.clear();
  stop?.();
  stop = undefined;
  setClickPrivacy();
  close();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

/** Starts a real recorder with this privacy. Sampling is 0, so it only hands its selectors over and never loads rrweb. */
function replayStarts(privacy?: Partial<ReplayPrivacyConfig>): void {
  const recorder = new ReplayRecorder({ privacy, sessionSampleRate: 0, errorSampleRate: 0 });
  expect(recorder.start()).toBeNull();
}

/** Clicks `selector` in `html` and returns the click breadcrumb that reached the stubbed `fetch`. */
async function click(html: string, selector = "button, a"): Promise<Crumb> {
  document.body.innerHTML = html;
  // A link is not followed: jsdom cannot navigate.
  document.addEventListener("click", (e) => e.preventDefault(), { once: true });
  document.querySelector(selector)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  captureException(new Error("probe"));
  await flush();
  const events = bodies.flatMap((b) => b.events).filter((e) => e.type === "error");
  return events.at(-1)!.event.breadcrumbs.filter((c) => c.category === "ui.click").at(-1)!;
}

describe("the defaults", () => {
  it("sends no text for a link marked .private, and no part of the address anywhere", async () => {
    const crumb = await click('<a class="private" href="mailto:john@example.com">john@example.com</a>');
    expect(crumb.message).toBe("a.private");
    expect(crumb.data).toEqual({ tag: "a", class: "private" });
    expect(JSON.stringify(crumb)).not.toMatch(/john|example\.com/);
    expect(rawBodies.join("")).not.toMatch(/john@|john%40/);
  });

  it.each([
    ["[data-private]", '<div data-private><button id="pay">Pay 4111 1111 1111 1111</button></div>'],
    ["[data-codmir-block]", '<div data-codmir-block><button id="pay">Pay 4111 1111 1111 1111</button></div>'],
    ["[data-block-replay]", '<div data-block-replay><button id="pay">Pay 4111 1111 1111 1111</button></div>'],
  ])("sends no text for a button inside %s", async (_marker, html) => {
    const crumb = await click(html);
    expect(crumb.message).toBe("button#pay");
    expect(JSON.stringify(crumb)).not.toMatch(/4111|Pay/);
  });

  it("still gives the text of a plain button", async () => {
    expect((await click("<button>Save</button>")).message).toBe('button "Save"');
  });
});

describe("the privacy replay was started with", () => {
  it("hides a button inside an added mask selector", async () => {
    replayStarts({ maskSelectors: [".secret"] });
    const crumb = await click('<section class="secret"><button>Reveal</button></section>');
    expect(crumb.message).toBe("button");
    expect(JSON.stringify(crumb)).not.toContain("Reveal");
  });

  it("hides a button inside an added block selector", async () => {
    replayStarts({ blockSelectors: ["#vault"] });
    expect((await click('<div id="vault"><button>Open</button></div>')).message).toBe("button");
  });

  it("sends the text of a .private button again when the app dropped that default", async () => {
    replayStarts({ dropDefaultSelectors: [".private"] });
    expect((await click('<button class="private">Buy</button>')).message).toBe('button.private "Buy"');
  });

  it("keeps the other defaults when one is dropped", async () => {
    replayStarts({ dropDefaultSelectors: [".private"] });
    expect((await click("<div data-private><button>Buy</button></div>")).message).toBe("button");
  });

  it("sends no text for any click with maskAllText", async () => {
    replayStarts({ maskAllText: true });
    expect((await click("<button>Save</button>")).message).toBe("button");
    expect((await click('<a href="/x">Home</a>')).message).toBe("a");
  });

  it("sends no text for a link inside a rich-text area while maskAllInputs is on", async () => {
    replayStarts({ maskAllInputs: true });
    const crumb = await click('<div contenteditable="true">see <a href="/x">my secret note</a></div>');
    expect(crumb.message).toBe("a");
    expect(JSON.stringify(crumb)).not.toContain("secret note");
  });

  it("sends the text of that link with maskAllInputs off and no other mask", async () => {
    replayStarts({ maskAllInputs: false });
    expect((await click('<div contenteditable="true">see <a href="/x">my note</a></div>')).message).toBe('a "my note"');
  });

  it("skips an invalid selector, hides with the others and throws nothing", async () => {
    // "[data-x" alone is closed by the parser and so valid; "a]" is not, so closest() throws on it and the skip really runs.
    expect(() => document.body.closest("a]")).toThrow();
    replayStarts({ maskSelectors: ["[data-x", "a]", ".secret"] });
    expect((await click('<div data-private><button>Pay</button></div>')).message).toBe("button");
    expect((await click('<div class="secret"><button>Pay</button></div>')).message).toBe("button");
    expect((await click("<button>Save</button>")).message).toBe('button "Save"');
  });
});

describe("the text that is sent", () => {
  it("is scrubbed of secrets on its way out, as every breadcrumb message is", async () => {
    const crumb = await click("<button>Copy token=abc123def456ghi</button>");
    expect(crumb.message).toContain("Copy token=[secret]");
    expect(rawBodies.join("")).not.toContain("abc123def456ghi");
  });

  it("keeps the closing quote of the text after a redacted value", async () => {
    expect((await click("<button>Copy token=abc123def</button>")).message).toBe('button "Copy token=[secret]"');
  });

  it("replaces an email address with [email]", async () => {
    expect((await click("<button>john@example.com</button>")).message).toBe('button "[email]"');
    const link = (await click('<a href="mailto:x">Write to john@example.com now</a>')).message;
    expect(link).toBe('a "Write to [email] now"');
  });

  it("replaces a card number with [num], spaced, dashed or bare", async () => {
    expect((await click("<button>Pay 4111 1111 1111 1111</button>")).message).toBe('button "Pay [num]"');
    expect((await click("<button>Pay 4111-1111-1111-1111</button>")).message).toBe('button "Pay [num]"');
    expect((await click("<button>Pay 4111111111111111</button>")).message).toBe('button "Pay [num]"');
  });

  it("redacts before it cuts, so an address across the 50th character leaks no part", async () => {
    const message = (await click(`<button>${"x ".repeat(20)}john@example.com</button>`)).message;
    expect(message).not.toContain("@");
    expect(message).not.toContain("example");
    const card = (await click(`<button>${"x ".repeat(23)}4111 1111 1111 1111</button>`)).message;
    expect(card).not.toMatch(/4111|1111/);
  });

  it("cuts a long plain text at exactly 50 characters, trimmed as before", async () => {
    const text = "abcdefghi ".repeat(5) + "abcdefghij";
    expect(text).toHaveLength(60);
    expect((await click(`<button>  ${text}  </button>`)).message).toBe(`button "${text.slice(0, 50)}"`);
  });

  it("keeps what is not an email or a card number, as written", async () => {
    // The full redactor rewrites each of these; click text is only scrubbed of emails and card numbers.
    for (const [html, input, shown] of [
      ["<a href=\"/x\">Open /orders/12345</a>", "Open /orders/12345", 'a "Open /orders/12345"'],
      ["<button>Ping 10.0.0.1</button>", "Ping 10.0.0.1", 'button "Ping 10.0.0.1"'],
    ] as const) {
      expect(redact(input)).not.toBe(input);
      expect((await click(html)).message).toBe(shown);
    }
  });

  it("scans only the start of a huge text, and still catches an address inside the first 50 characters", async () => {
    const text = `${"x ".repeat(15)}john@example.com${" y".repeat(50_000)}`;
    expect(text.length).toBeGreaterThan(100_000);
    const message = (await click(`<a href="/x">${text}</a>`)).message;
    expect(message).toContain("[email]");
    expect(message).not.toContain("@");
  });

  it("keeps ordinary text and short numbers, and a private element still sends no text", async () => {
    expect((await click("<button>Save</button>")).message).toBe('button "Save"');
    expect((await click("<button>Order 1234</button>")).message).toBe('button "Order 1234"');
    expect((await click("<button data-private>john@example.com</button>")).message).toBe("button");
    expect(redactSecrets("john@example.com")).toBe("john@example.com");
  });
});

describe("the root entry stays light", () => {
  it.each(["../browser-breadcrumbs.ts", "../click-privacy.ts"])("%s imports neither rrweb nor the replay recorder", (file) => {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    const specifiers = [...source.matchAll(/^\s*(?:import|export)\b[^;]*?from\s*["']([^"']+)["']/gm)].map((m) => m[1]);
    // The scan sees real imports: the installer does import the small module.
    if (file.includes("breadcrumbs")) expect(specifiers).toContain("./click-privacy");
    expect(specifiers.filter((s) => /rrweb|replay/.test(s))).toEqual([]);
  });
});

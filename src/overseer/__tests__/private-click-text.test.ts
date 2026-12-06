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

  // Pins the documented policy of the event scrubber (emails and numbers are not secrets): only a privacy marker keeps them off.
  it("keeps an email address or a card number, which are not secrets, unless the element is marked private", async () => {
    expect((await click("<button>john@example.com</button>")).message).toBe('button "john@example.com"');
    expect((await click("<button>Pay 4111 1111 1111 1111</button>")).message).toBe('button "Pay 4111 1111 1111 1111"');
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

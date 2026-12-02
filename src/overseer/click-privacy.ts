/**
 * Which elements a click breadcrumb sends no text for: those under a privacy marker session replay honours. Its own
 * small module so the root entry can ask the question without importing the recorder: replay hands the selectors it
 * resolved to {@link setClickPrivacy} when it starts, and `browser-breadcrumbs` only reads them.
 */

/** The mask selectors every replay has: text under them is replaced. Replay's defaults are these strings. */
export const DEFAULT_MASK_SELECTORS: readonly string[] = ["[data-private]", ".private"];

/** The block selectors every replay has: what is under them is not recorded. `[data-block-replay]` is the older attribute. */
export const DEFAULT_BLOCK_SELECTORS: readonly string[] = ["[data-codmir-block]", "[data-block-replay]"];

/** What replay resolved: its mask and block selectors (defaults dropped by the app already left out) and `maskAllText`. */
export interface ClickPrivacy {
  selectors: readonly string[];
  maskAllText: boolean;
}

const DEFAULTS: ClickPrivacy = { selectors: [...DEFAULT_MASK_SELECTORS, ...DEFAULT_BLOCK_SELECTORS], maskAllText: false };

let current: ClickPrivacy = DEFAULTS;

/** Replay's resolved selectors replace the defaults, which they already hold unless the app dropped one. `undefined` goes back to the defaults. */
export function setClickPrivacy(privacy?: ClickPrivacy): void {
  current = privacy ? { selectors: [...privacy.selectors], maskAllText: privacy.maskAllText } : DEFAULTS;
}

/**
 * Whether the text of `el` stays on the page: `maskAllText`, or `el` or an ancestor matches a selector. Each selector is
 * tried alone, so one the browser cannot parse is skipped and the others still count.
 */
export function isTextPrivate(el: Element): boolean {
  if (current.maskAllText) return true;
  for (const selector of current.selectors) {
    try {
      if (el.closest(selector)) return true;
    } catch {
      // an invalid selector of the app hides nothing and breaks nothing
    }
  }
  return false;
}

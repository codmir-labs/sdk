/**
 * The line `inject` adds to a bundle. It records the bundle's debug id in one global registry, keyed by the stack trace
 * of the moment the bundle runs: that stack names the bundle's own file, so a later step can match a frame's file URL to
 * its id. The registry is `globalThis.__codmirDebugIds`, with `self`, `window` and `global` for old runtimes. It is
 * one expression statement in its own function, wrapped in try/catch, uses no `this`, and defines nothing else, so it
 * runs the same in strict mode, in an ES module, in a browser, in a worker and in Node.
 */
export const debugIdSnippet = (id: string): string =>
  `;!function(){try{var e=new Error,s=e.stack,g="undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:"undefined"!=typeof window?window:"undefined"!=typeof global?global:{};s&&((g.__codmirDebugIds=g.__codmirDebugIds||{})[s]="${id}")}catch(e){}}();`;

export const debugIdComment = (id: string): string => `//# debugId=${id}`;

/**
 * Makes jsdom's `localStorage` and `sessionStorage` the ones a jsdom test sees.
 *
 * Node 25 and later define `localStorage` and `sessionStorage` on `globalThis`, and without `--localstorage-file` they
 * answer `undefined`. vitest 1.6 copies a jsdom window's properties onto the global but skips a name the global already
 * has unless the name is in its fixed list, and `localStorage` and `sessionStorage` are not in it, so Node's accessors
 * stay and hide the window's storage. This puts the window's storage back, only where the global does not already
 * answer it. It returns a function that puts the global's own property back.
 */
const NAMES = ["localStorage", "sessionStorage"] as const;

type Target = Record<string, unknown>;

// What the global answers for `name`. Node 22 and 24 with `--experimental-webstorage` and no file throw on the read.
function answers(target: Target, name: string): unknown {
  try {
    return target[name];
  } catch {
    return undefined;
  }
}

export function useWindowStorage(global: object, win: object): () => void {
  const target = global as Target;
  const source = win as Target;
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const name of NAMES) {
    const storage = source[name];
    if (storage === undefined || answers(target, name) === storage) continue;
    const original = Object.getOwnPropertyDescriptor(target, name);
    if (original && !original.configurable) {
      throw new Error(`${name} on the global cannot be redefined, so the jsdom window's ${name} cannot replace it`);
    }
    originals.set(name, original);
    Object.defineProperty(target, name, { get: () => source[name], configurable: true, enumerable: original?.enumerable ?? true });
  }
  return () => {
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(target, name, original);
      else delete target[name];
    }
  };
}

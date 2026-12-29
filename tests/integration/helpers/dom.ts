/** Minimal in-memory Storage stand-in — avoids pulling jsdom into the node test env. */
export function memoryStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
    key: (i: number) => [...data.keys()][i] ?? null,
    get length() {
      return data.size;
    },
  } as Storage;
}

/** Minimal addEventListener/removeEventListener stub standing in for `document` or `window`. */
export function fakeTarget<E extends string = string>(): {
  target: { addEventListener: (t: string, fn: () => void) => void; removeEventListener: (t: string, fn: () => void) => void };
  fire: (type: E) => void;
} {
  const handlers = new Map<string, Set<() => void>>();
  const target = {
    addEventListener: (type: string, fn: () => void) => {
      let set = handlers.get(type);
      if (!set) {
        set = new Set();
        handlers.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      handlers.get(type)?.delete(fn);
    },
  };
  return { target, fire: (type) => handlers.get(type)?.forEach((fn) => fn()) };
}

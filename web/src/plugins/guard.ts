/**
 * A plugin that hangs the page would hang it on every visit, since it is loaded on every visit. So what is just being
 * started is written down before it runs and struck out after it did; what a new page finds there never came back, and
 * is left off. In `localStorage` and not with what else is kept: this has to be written before the next line runs, and
 * a database writes only once the page is free again.
 */
const TRYING = 'vrl-plugins-trying';

type Box = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const boxOfBrowser = (): Box | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

export function createGuard(box: Box | null = boxOfBrowser()) {
  /** How often each is being started: a plugin can be loaded and its room shown at once. */
  const trying = new Map<string, number>();
  const write = (): void => {
    try {
      if (trying.size === 0) box?.removeItem(TRYING);
      else box?.setItem(TRYING, JSON.stringify([...trying.keys()]));
    } catch {
      // A full or refused storage: then there is no guard, and the plugins work all the same.
    }
  };
  const before = ((): string[] => {
    try {
      const found: unknown = JSON.parse(box?.getItem(TRYING) ?? '[]');
      return Array.isArray(found) ? found.filter((url): url is string => typeof url === 'string') : [];
    } catch {
      return [];
    }
  })();
  write();
  return {
    /** What the page before this one started and never came back from. */
    stuck: before as readonly string[],
    begin(url: string): void {
      trying.set(url, (trying.get(url) ?? 0) + 1);
      write();
    },
    end(url: string): void {
      const left = (trying.get(url) ?? 0) - 1;
      if (left > 0) trying.set(url, left);
      else trying.delete(url);
      write();
    },
    /** The page goes in good order. */
    clear(): void {
      trying.clear();
      write();
    },
  };
}

export type Guard = ReturnType<typeof createGuard>;

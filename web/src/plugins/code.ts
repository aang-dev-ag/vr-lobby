/**
 * A plugin's files as its code sees them, and its script run as a module. The files lie in this browser and not at an
 * address, so a path beside the script is answered with an address of the browser's own for that file (`blob:`).
 */
import type { PluginFiles } from './bundle.ts';

/** An address that leads nowhere (RFC 2606), for paths to be worked out from. */
const BASE = 'https://plugin.invalid/';

export interface OpenFiles {
  /** Of the script: what lies beside it is found from there, with `asset` or with the plugin's own `new URL(path, url)`. */
  readonly url: string;
  /** The address of a file, by its path from the script. An address of the web is given back as it is. */
  asset: (path: string) => string;
  /** For what is loaded from a file that names others, as a .gltf does: the address of one beside `path`. */
  beside(path: string): string;
  /** Any address: of a file of this plugin where it means one. */
  resolve: (address: string) => string;
  run(): Promise<unknown>;
  close(): void;
}

/**
 * What the script's own `URL` is, by plugin: `new URL('./x', ctx.url).href` is how a script finds a file beside it
 * everywhere else, so it finds it here.
 */
const scriptUrls = ((globalThis as Record<symbol, unknown>)[Symbol.for('vr-lobby.plugin-urls')] ??= new Map()) as Map<string, typeof URL>;
let opened = 0;

export function openFiles(id: string, { main, files }: PluginFiles): OpenFiles {
  const root = `${BASE}${id}/`;
  const url = `${root}${encodeURI(main)}`;
  const addresses = new Map<string, string>();
  const token = `${id} ${++opened}`;

  const resolve = (address: string): string => {
    if (!address.startsWith(BASE)) return address;
    const path = decodeURIComponent(address.slice(root.length).replace(/[?#].*$/, ''));
    const known = addresses.get(path);
    if (known) return known;
    const file = address.startsWith(root) ? files.get(path) : undefined;
    if (!file) throw new Error(`the plugin has no file "${path}"`);
    const made = URL.createObjectURL(file);
    addresses.set(path, made);
    return made;
  };
  const asset = (path: string): string => resolve(new URL(path, url).href);

  scriptUrls.set(
    token,
    class extends URL {
      constructor(path: string | URL, base?: string | URL) {
        const mine = String(base).startsWith(root);
        super(mine ? asset(String(path)) : path, mine ? undefined : base);
      }
    },
  );
  return {
    url,
    asset,
    beside: (path) => new URL('.', new URL(path, url)).href,
    resolve,
    async run() {
      // On the script's first line, so that its lines keep their numbers.
      const head = `const URL = globalThis[Symbol.for('vr-lobby.plugin-urls')].get(${JSON.stringify(token)}); `;
      const address = URL.createObjectURL(new Blob([head, files.get(main)!, `\n//# sourceURL=${url}\n`], { type: 'text/javascript' }));
      try {
        return await import(/* @vite-ignore */ address);
      } finally {
        URL.revokeObjectURL(address);
      }
    },
    close(): void {
      for (const address of addresses.values()) URL.revokeObjectURL(address);
      addresses.clear();
      scriptUrls.delete(token);
    },
  };
}

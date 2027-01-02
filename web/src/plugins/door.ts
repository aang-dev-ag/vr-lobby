/** Plugins (docs/PLUGINS.md), as the page holds them: all of it is fetched as the page starts, since the first download is full. */
import type { PluginsDoorPage, PluginsPart } from './page.ts';

export function createPlugins(page: PluginsDoorPage) {
  let disposed = false;
  const ready = import('./page.ts').then(async ({ createPluginsPart }) => {
    const part = await createPluginsPart(page);
    if (disposed) part.dispose();
    else plugins.part = part;
    return part;
  });
  ready.catch((err: unknown) => console.warn('[plugins] are not available:', err));
  const plugins = {
    /** Null until it was fetched. */
    part: null as PluginsPart | null,
    toggle: (): void => void ready.then((part) => part.toggle()),
    dispose(): void {
      disposed = true;
      plugins.part?.dispose();
    },
  };
  return plugins;
}

export type Plugins = ReturnType<typeof createPlugins>;

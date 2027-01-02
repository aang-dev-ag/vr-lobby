/** The plugins of this page with their window, as `main.ts` uses them once they are here (door.ts). */
import type { WebRTCPeer } from '../net/webrtcPeer.ts';
import type { Movable } from '../ui/movable.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import { createPluginsHost, type PluginsPage } from './host.ts';
import type { PluginsWindow } from './window.ts';

export interface PluginsDoorPage extends Omit<PluginsPage, 'line' | 'arrived'> {
  peer: () => WebRTCPeer | null;
}

export async function createPluginsPart(page: PluginsDoorPage) {
  let window_: PluginsWindow | null = null;
  let disposed = false;

  /** The window is made when it is first opened. */
  const open = async (then: (shown: PluginsWindow) => void): Promise<void> => {
    try {
      const [made, { createPluginsWindow }] = await Promise.all([making, import('./window.ts')]);
      if (disposed) return;
      window_ ??= createPluginsWindow(page.stage.scene, () => page.stage.getListenerPose(), made);
      then(window_);
    } catch (err) {
      page.say(`The plugins cannot be shown: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const making = createPluginsHost({
    ...page,
    line: {
      queued: () => page.peer()?.controlQueued ?? null,
      drained: () => page.peer()?.controlDrained() ?? new Promise<void>(() => undefined),
    },
    arrived: () => void open((shown) => shown.show()),
  });
  const host = await making;

  return {
    host,
    get window(): PluginsWindow | null {
      return window_;
    },
    toggle: (): void => void open((shown) => shown.toggle()),
    panels: (): readonly ScenePanel[] => (window_ ? [window_.panel] : []),
    movables: (): readonly Movable[] => window_?.panel.movables() ?? [],
    update(dtSec: number, nowMs: number): void {
      host.frame(dtSec, nowMs);
      window_?.update(nowMs);
    },
    dispose(): void {
      disposed = true;
      window_?.dispose();
      host.dispose();
    },
  };
}

export type PluginsPart = Awaited<ReturnType<typeof createPluginsPart>>;

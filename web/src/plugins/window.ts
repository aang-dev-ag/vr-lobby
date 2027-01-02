/** The Plugins window: fetched when it is first opened, since the window library is too large for the page's start. */
import type * as THREE from 'three';
import { UiWindows } from '../ui/windows.ts';
import type { PluginsHost } from './host.ts';
import { pickFiles } from './picker.ts';
import { pluginsContent, type PluginsActions } from './view.ts';

const WINDOW = 'plugins';
/** What the two do elsewhere (who is in which room, what a frame takes) shows after at most this long. */
const LOOK_MS = 500;

export function createPluginsWindow(scene: THREE.Scene, head: () => { pos: THREE.Vector3; forward: THREE.Vector3 }, host: PluginsHost) {
  const windows = new UiWindows();
  scene.add(windows.group);
  let removing: string | null = null;
  let drawn = '';
  let lookedMs = 0;

  const actions: PluginsActions = {
    addFile: () => pickFiles(false, (files) => void host.add(files)),
    addFolder: () => pickFiles(true, (files) => void host.add(files)),
    share: (id) => void host.share(id),
    retry: (id) => host.retry(id),
    setOn: (id, on) => host.setOn(id, on),
    askRemove(id) {
      removing = id;
      render();
    },
    remove(id) {
      removing = null;
      host.remove(id);
    },
    go: (room) => void host.go(room),
    portal: (room) => host.portal(room),
  };

  function render(fresh = false): void {
    if (!fresh && !windows.holds(WINDOW)) return;
    const model = { ...host.view(), removing };
    const key = JSON.stringify(model);
    // Every drawing paints and uploads the window.
    if (!fresh && key === drawn) return;
    drawn = key;
    const { pos, forward } = head();
    windows.show(WINDOW, pluginsContent(model, actions), { head: pos, forward, ...(fresh ? { place: 'front' as const } : {}) });
  }
  const unsubscribe = host.subscribe(() => render());

  return {
    panel: windows,
    actions,
    get open(): boolean {
      return windows.has(WINDOW);
    },
    /** Opens it where the player looks, or draws it anew where it stands. */
    show: (): void => render(!windows.has(WINDOW)),
    toggle(): void {
      if (windows.has(WINDOW)) windows.close(WINDOW);
      else render(true);
    },
    update(nowMs: number): void {
      if (!windows.has(WINDOW)) return;
      windows.update(head().pos);
      if (nowMs - lookedMs < LOOK_MS) return;
      lookedMs = nowMs;
      render();
    },
    dispose(): void {
      unsubscribe();
      windows.dispose();
    },
  };
}

export type PluginsWindow = ReturnType<typeof createPluginsWindow>;

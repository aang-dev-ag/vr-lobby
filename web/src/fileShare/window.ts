/** The Share files window: fetched when it is first shown, since the window library is too large for the page's start. */
import type * as THREE from 'three';
import { UiWindows } from '../ui/windows.ts';
import { fileShareContent, type FileShareActions, type FileShareModel } from './view.ts';

const WINDOW = 'files';

export function createFileShareWindow(scene: THREE.Scene, head: () => { pos: THREE.Vector3; forward: THREE.Vector3 }, model: () => FileShareModel, actions: FileShareActions) {
  const windows = new UiWindows(undefined, undefined, {});
  scene.add(windows.group);
  let drawn = '';

  function render(fresh = false): void {
    if (!fresh && !windows.holds(WINDOW)) return;
    const now = model();
    const key = JSON.stringify(now);
    // Every drawing paints and uploads the window.
    if (!fresh && key === drawn) return;
    drawn = key;
    const { pos, forward } = head();
    windows.show(WINDOW, fileShareContent(now, actions), { head: pos, forward, ...(fresh ? { place: 'front' as const } : {}) });
  }

  return {
    panel: windows,
    render: (): void => render(),
    /** Opens it where the player looks, or draws it anew where it stands. */
    show: (): void => render(!windows.has(WINDOW)),
    toggle(): void {
      if (windows.has(WINDOW)) windows.close(WINDOW);
      else render(true);
    },
    update(): void {
      if (windows.has(WINDOW)) windows.update(head().pos);
    },
    dispose: (): void => windows.dispose(),
  };
}

export type FileShareWindow = ReturnType<typeof createFileShareWindow>;

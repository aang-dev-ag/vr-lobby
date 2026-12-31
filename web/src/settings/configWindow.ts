/**
 * The config menu's window, made of the reusable parts. Fetched when the player first opens it
 * (configDoor.ts), since the window library is too large for the page's first download.
 */
import type * as THREE from 'three';
import type { UiContent } from '../ui/elements.ts';
import { UiWindows } from '../ui/windows.ts';

const WINDOW = 'config';
/** The largest window there is, this wide in the room. */
const WIDTH_PX = 1600;
const WIDTH_M = 1.3;

export interface ConfigWindow {
  readonly panel: UiWindows;
  readonly open: boolean;
  show(content: UiContent, head: { pos: THREE.Vector3; forward: THREE.Vector3 }, fresh: boolean): void;
  close(): void;
}

export function createConfigWindow(scene: THREE.Scene, onClose: () => void): ConfigWindow {
  // A set of its own, the player's alone: no agent's window op reaches it, and the friend is not shown it.
  const windows = new UiWindows(undefined, undefined, { widthPx: WIDTH_PX, viewPx: 1100, fixedHeight: true, metresPerPx: WIDTH_M / WIDTH_PX });
  scene.add(windows.group);
  return {
    panel: windows,
    get open() {
      return windows.has(WINDOW);
    },
    show(content, { pos, forward }, fresh) {
      windows.show(WINDOW, content, { head: pos, forward, ...(fresh ? { place: 'front' as const } : {}), onClose });
    },
    close: () => void windows.close(WINDOW),
  };
}

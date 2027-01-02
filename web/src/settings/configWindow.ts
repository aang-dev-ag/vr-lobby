/**
 * The config menu's window, made of the reusable parts. Fetched when the player first opens it
 * (configDoor.ts), since the window library is too large for the page's first download.
 */
import type * as THREE from 'three';
import type { UiContent } from '../ui/elements.ts';
import { UiWindows } from '../ui/windows.ts';

const WINDOW = 'config';
/** As it opens: this wide on its canvas and in the room. */
const WIDTH_PX = 1600;
const WIDTH_M = 1.3;
/**
 * Pulled by its corner it gets more or less room, with its letters the size they are, as a window on a desktop
 * does: its rows and cards find their places anew (configContent.ts). The smallest still has a row's control
 * whole. The largest keeps its canvas, which is painted anew when a setting changes, to about twice the one it
 * opens with; that this is quick enough on a headset is not measured yet.
 */
const LIMITS = { width: [960, 2400], view: [400, 1600] } as const;

export interface ConfigWindow {
  readonly panel: UiWindows;
  readonly open: boolean;
  /** Open, in this room or another. */
  readonly held: boolean;
  show(content: UiContent, head: { pos: THREE.Vector3; forward: THREE.Vector3 }, fresh: boolean): void;
  close(): void;
}

export function createConfigWindow(scene: THREE.Scene, onClose: () => void): ConfigWindow {
  // A set of its own, the player's alone: no agent's window op reaches it, and the friend is not shown it.
  const windows = new UiWindows(undefined, undefined, { widthPx: WIDTH_PX, viewPx: 1100, fixedHeight: true, metresPerPx: WIDTH_M / WIDTH_PX, resizable: 'reflow', limits: LIMITS });
  scene.add(windows.group);
  return {
    panel: windows,
    get open() {
      return windows.has(WINDOW);
    },
    get held() {
      return windows.holds(WINDOW);
    },
    show(content, { pos, forward }, fresh) {
      windows.show(WINDOW, content, { head: pos, forward, ...(fresh ? { place: 'front' as const } : {}), onClose });
    },
    close: () => void windows.close(WINDOW),
  };
}

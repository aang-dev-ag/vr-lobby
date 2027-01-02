/**
 * The Voices window itself: a window of the lobby's own, made of the reusable parts. Fetched when the
 * player first opens it (voicePicker.ts), since the window library is too large for the page's first
 * download.
 */
import type * as THREE from 'three';
import type { Movable } from '../../ui/movable.ts';
import { UiWindows } from '../../ui/windows.ts';
import { voicePickerContent, type PickerActions, type PickerModel } from './pickerView.ts';

const WINDOW = 'voices';

export interface PickerWindow {
  readonly panel: UiWindows;
  readonly group: THREE.Object3D;
  readonly open: boolean;
  /** Open, in this room or another. */
  readonly held: boolean;
  movables(): Movable[];
  /** Opens it in front of the player, or draws it again where it stands. */
  show(model: PickerModel, fresh: boolean): void;
  close(): void;
  update(head: THREE.Vector3): void;
  dispose(): void;
}

export function createPickerWindow(scene: THREE.Scene, head: () => { pos: THREE.Vector3; forward: THREE.Vector3 }, actions: PickerActions, onClose: () => void): PickerWindow {
  // A set of its own, the player's alone: no agent's window op reaches it.
  const windows = new UiWindows(undefined, undefined, {});
  scene.add(windows.group);
  return {
    panel: windows,
    group: windows.group,
    get open() {
      return windows.has(WINDOW);
    },
    get held() {
      return windows.holds(WINDOW);
    },
    movables: () => windows.movables(),
    show(model, fresh) {
      const { pos, forward } = head();
      windows.show(WINDOW, voicePickerContent(model, actions), { head: pos, forward, ...(fresh ? { place: 'front' as const } : {}), onClose });
    },
    close: () => void windows.close(WINDOW),
    update: (at) => windows.update(at),
    dispose: () => windows.dispose(),
  };
}

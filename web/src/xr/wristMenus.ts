/**
 * The two menus worn on the wrists, as the room's pointers see them: the lobby menu on the left
 * (wristMenu.ts), pressed by the right hand, and the quick keys on the right (quickMenu.ts), pressed by
 * the left one.
 */
import * as THREE from 'three';
import type { HandPose, Handedness } from './hands.ts';
import { QuickMenu } from './quickMenu.ts';
import { WristMenu, type MenuTarget } from './wristMenu.ts';

export class WristMenus {
  readonly object = new THREE.Group();
  readonly menu: WristMenu;
  readonly quick = new QuickMenu();

  constructor(selectedId: string, thumbnails: ReadonlyMap<string, HTMLCanvasElement>, onPress: (target: MenuTarget) => void) {
    this.menu = new WristMenu(selectedId, thumbnails, onPress);
    this.object.add(this.menu.object, this.quick.object);
  }

  /** `side` wears an open menu, so that hand points at nothing. */
  wears(side: Handedness): boolean {
    return side === 'left' ? this.menu.side !== null : this.quick.open;
  }

  update(dtSec: number, hands: Readonly<Record<Handedness, HandPose | null>>, headPos: THREE.Vector3, busy: Readonly<Record<Handedness, boolean>>): void {
    this.menu.update(dtSec, hands, headPos, busy);
    this.quick.update(dtSec, hands.right, headPos, busy.right);
  }

  /** Points `side` at the menu on the other wrist. */
  aim(side: Handedness, origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    return side === 'right' ? this.menu.aim(side, origin, direction) : this.quick.aim(origin, direction);
  }

  clearAim(side: Handedness): void {
    if (side === 'right') this.menu.clearAim(side);
    else this.quick.clearAim();
  }

  press(side: Handedness): void {
    if (side === 'right') this.menu.press();
    else this.quick.press();
  }

  release(side: Handedness): void {
    if (side === 'right') this.menu.release(side);
    else this.quick.release();
  }

  /** Where a target of either menu is, for automated tests. */
  targetPosition(target: MenuTarget): number[] | null {
    return this.menu.targetPosition(target) ?? this.quick.targetPosition(target);
  }

  hide(): void {
    this.menu.hide();
    this.quick.hide();
  }

  dispose(): void {
    this.menu.dispose();
    this.quick.dispose();
  }
}

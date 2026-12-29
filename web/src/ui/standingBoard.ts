import * as THREE from 'three';
import type { ScenePanel } from '../scene/lobbyScene.ts';
import { Button, Row, type UiContent, type UiElement } from './elements.ts';
import { HEADER_PX } from './frame.ts';
import type { Measure } from './text.ts';
import { BOARD_M, SPACE, WINDOW_PX } from './theme.ts';
import { UiWindow } from './window.ts';

/**
 * A board that stands on the floor on two posts, for the players to walk up to: a window (window.ts)
 * with no buttons in its bar, whose content scrolls by the stick, by pulling it and by its scrollbar,
 * with Up, Down, Top and its own buttons under it. All boards are one size and look the same.
 *
 * Its group stands on the floor, so that the room's arranger can move it like any furniture.
 */

const HEIGHT_PX = Math.round((BOARD_M.height / BOARD_M.width) * WINDOW_PX);
/** What is left of the canvas for the content. */
const VIEW_PX = HEIGHT_PX - HEADER_PX - SPACE.gap - SPACE.button - SPACE.pad;
const STEP_PX = Math.round(VIEW_PX * 0.8);

export interface BoardButton {
  label: string;
  /** Without it the button cannot be pressed. */
  press?: () => void;
}

export interface StandingBoardOptions {
  name: string;
  title: string;
  /** The middle of its face; the height is above the floor. */
  position: Readonly<[number, number, number]>;
  yaw: number;
  /** Without a canvas (a test in Node) text is measured roughly. */
  measure?: Measure;
}

export class StandingBoard implements ScenePanel {
  readonly group = new THREE.Group();
  readonly title: string;
  private readonly window: UiWindow;
  private children: readonly UiElement[] = [];
  private actions: readonly BoardButton[] = [];
  /** Which buttons answer and which page it says, so that it is laid out again only when that changes. */
  private shown = '';

  constructor(options: StandingBoardOptions) {
    this.title = options.title;
    const [x, y, z] = options.position;
    this.group.name = options.name;
    this.group.position.set(x, 0, z);
    this.group.rotation.y = options.yaw;
    this.window = new UiWindow({
      ...(options.measure ? { measure: options.measure } : {}),
      shareable: false,
      movable: false,
      resizable: false,
      viewPx: VIEW_PX,
      fixedHeight: true,
      dragScroll: true,
      metresPerPx: BOARD_M.width / WINDOW_PX,
      onScroll: () => this.sync(),
    });
    this.group.add(this.window.group);
    this.show([]);
    this.window.standAt([0, y, 0], 0);
  }

  /** What it says, and its own buttons beside Up, Down and Top. */
  show(children: readonly UiElement[], actions: readonly BoardButton[] = []): void {
    this.children = children;
    this.actions = actions;
    // Twice: only once it is laid out is it known how far it scrolls.
    for (let i = 0; i < 2; i++) {
      this.shown = '';
      this.sync();
    }
  }

  get scrollTop(): number {
    return this.window.scrollTop;
  }

  get maxScroll(): number {
    return this.window.scrollTop + this.window.scrollFromEnd;
  }

  private sync(): void {
    const top = this.scrollTop;
    const max = this.maxScroll;
    const up = top > 0;
    const down = top < max;
    const pages = Math.max(1, Math.ceil((max + VIEW_PX) / VIEW_PX));
    const page = max > 0 ? Math.round((top / max) * (pages - 1)) + 1 : 1;
    const key = `${up} ${down} ${page} ${pages}`;
    if (key === this.shown) return;
    this.shown = key;
    const content: UiContent = {
      title: this.title,
      children: this.children,
      ...(max > 0 ? { tag: { text: `${page} / ${pages}`, tone: 'accent' }, hint: 'Stick or pull to scroll' } : {}),
      footer: [
        Row([
          Button('▲ Up', up ? () => this.scroll(-STEP_PX) : undefined),
          Button('▼ Down', down ? () => this.scroll(STEP_PX) : undefined),
          Button('Top', up ? () => this.scroll(-this.scrollTop) : undefined),
          ...this.actions.map((a) => Button(a.label, a.press)),
        ]),
      ],
    };
    this.window.setContent(content);
  }

  /** Once a frame: paints what changed. */
  update(): void {
    // It follows nothing, so where the head is does not matter.
    this.window.update(this.group.position);
  }

  intersect(origin: THREE.Vector3, direction: THREE.Vector3, holding = false): number | null {
    return this.window.intersect(origin, direction, holding);
  }

  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    return this.window.aim(origin, direction);
  }

  clearAim(): void {
    this.window.clearAim();
  }

  press(): boolean {
    return this.window.press();
  }

  release(): void {
    this.window.release();
  }

  scroll(dy: number): void {
    this.window.scroll(dy);
  }

  dispose(): void {
    this.window.dispose();
    this.group.removeFromParent();
  }
}

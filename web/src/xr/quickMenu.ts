/**
 * The quick actions worn on the right wrist: keys that are hard to say, for the text input the player used
 * last (quick/quickKeys.ts), which it names at its top. The left hand presses them.
 */
import * as THREE from 'three';
import { NO_TARGET, type QuickView } from '../quick/quickKeys.ts';
import { REPEATS, type QuickAction } from '../quick/actions.ts';
import { paintPanel } from '../ui/paint.ts';
import { PALETTE } from '../ui/theme.ts';
import type { HandPose } from './hands.ts';
import { GAP, MENU_W, PAD, button, cell, row } from './menu/cells.ts';
import type { MenuTarget } from './menu/types.ts';
import { paintWidgets, radiusOf, widgetKey, type Painters, type Widget } from './menu/widgets.ts';
import { Face, WristAnchor } from './wrist.ts';

/** What the menu asks of the room: where its actions go, and doing one. */
export interface QuickSource {
  view(actions: readonly QuickAction[]): QuickView;
  /** Null when done, else why not. */
  run(action: QuickAction, selecting: boolean): string | null;
}

const GRID_Y = 262;
const KEY_H = 112;
const HELD_DELAY_SEC = 0.5;
const HELD_EVERY_SEC = 0.08;
/** How often what it says about its target is asked for again while it is open. */
const LOOK_SEC = 0.2;
/** How long it says why something could not be done. */
const PROBLEM_SEC = 3;

const LABELS: ReadonlyArray<ReadonlyArray<readonly [QuickAction | 'select', string]>> = [
  [['backspace', 'Backspace'], ['delete', 'Delete'], ['delete_word', 'Delete word'], ['delete_sentence', 'Delete sentence']],
  [['delete_line', 'Delete line'], ['select_all', 'Select all'], ['undo', 'Undo'], ['redo', 'Redo']],
  [['copy', 'Copy'], ['cut', 'Cut'], ['paste', 'Paste'], ['escape', 'Esc']],
  [['home', 'Home'], ['up', '↑'], ['end', 'End'], ['tab', 'Tab']],
  [['left', '←'], ['down', '↓'], ['right', '→'], ['enter', 'Enter']],
];
const ACTIONS: readonly QuickAction[] = [...LABELS.flat().flatMap(([id]) => (id === 'select' ? [] : [id])), 'new_line'];

export const QUICK_W = MENU_W;
export const QUICK_H = GRID_Y + 6 * KEY_H + 5 * GAP + PAD;

/** The menu as a list of widgets. `selecting`: the arrows select. */
export function quickWidgets(view: QuickView, selecting: boolean, problem: string): Widget[] {
  const out: Widget[] = [
    { kind: 'grip', label: 'Quick keys', hint: 'Right wrist', rect: row(16, 64) },
    { kind: 'text', style: 'heading', text: view.kind ? `Goes to · ${view.kind}` : 'Goes to', rect: row(92, 30) },
    button(row(130, 116), null, view.name, { status: problem || view.preview, tone: problem ? 'off' : view.kind ? 'main' : 'plain', dim: !view.kind }),
  ];
  const at = (line: number): number => GRID_Y + line * (KEY_H + GAP);
  const key = (rect: Widget['rect'], id: QuickAction, label: string): Widget =>
    button(rect, `quick:${id}`, label, { center: true, dim: !view.kind || view.refused[id] !== undefined });
  LABELS.forEach((line, y) => line.forEach(([id, label], x) => out.push(key(cell(x, 4, at(y), KEY_H), id as QuickAction, label))));
  out.push(button(cell(0, 2, at(5), KEY_H), 'quick:select', 'Select with arrows', { center: true, tone: selecting ? 'on' : 'plain' }));
  out.push(key(cell(1, 2, at(5), KEY_H), 'new_line', 'New line'));
  return out;
}

const painters: Painters = { thumbnail: () => undefined, diag: null };

const actionOf = (target: MenuTarget): QuickAction | 'select' => target.slice('quick:'.length) as QuickAction | 'select';

export class QuickMenu {
  readonly object = new THREE.Group();
  private readonly face: Face<MenuTarget>;
  private readonly anchor: WristAnchor;
  private source: QuickSource | null = null;
  private view: QuickView = NO_TARGET;
  private selecting = false;
  private problem = '';
  private problemSec = 0;
  private lookSec = 0;
  private widgets: Widget[] = [];
  /** The key that is held down and goes on, and until when it waits. */
  private held: { target: MenuTarget; wait: number } | null = null;

  private readonly tmpOrigin = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();

  constructor() {
    this.face = new Face<MenuTarget>({
      size: { w: QUICK_W, h: QUICK_H },
      at: (x, y) => this.widgetAt(x, y)?.target ?? null,
      does: (target) => this.act(target),
      grabs: (target) => this.holdKey(target),
      worn: true,
    });
    this.face.group.visible = false;
    this.anchor = new WristAnchor('right', this.face.group, this.face.heightM, 0xfbbf24);
    this.object.add(this.face.group, this.anchor.band);
  }

  /** Until it has one it never opens. */
  setSource(source: QuickSource): void {
    this.source = source;
    this.lookSec = 0;
  }

  get open(): boolean {
    return this.anchor.open;
  }

  update(dtSec: number, hand: HandPose | null, headPos: THREE.Vector3, busy: boolean): void {
    const wasOpen = this.anchor.open;
    if (!this.source || !this.anchor.update(dtSec, hand, headPos, busy)) {
      if (wasOpen) this.close();
      return;
    }
    this.face.group.visible = true;
    if (!wasOpen) this.lookSec = 0;
    this.repeat(dtSec);
    this.lookSec -= dtSec;
    this.problemSec -= dtSec;
    if (this.problem && this.problemSec <= 0) {
      this.problem = '';
      this.lookSec = 0;
    }
    if (this.lookSec <= 0) this.look();
    const lit = this.face.target ? this.widgets.find((w) => w.target === this.face.target) : undefined;
    this.face.light(lit?.rect ?? null, lit ? radiusOf(lit) : undefined);
  }

  close(): void {
    this.anchor.close();
    this.face.cancel();
    this.face.clearAim();
    this.face.light(null);
    this.face.group.visible = false;
    this.held = null;
    this.selecting = false;
    this.problem = '';
  }

  hide(): void {
    this.close();
    this.anchor.hide();
  }

  /** Points the left hand at it; the distance along the ray when it is on the panel, else null. */
  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    if (!this.anchor.open) return null;
    this.object.updateWorldMatrix(true, false);
    const world = this.object.matrixWorld;
    return this.face.aim(this.tmpOrigin.copy(origin).applyMatrix4(world), this.tmpDir.copy(direction).transformDirection(world));
  }

  clearAim(): void {
    this.face.clearAim();
  }

  press(): void {
    this.face.cancel();
    this.face.press();
  }

  release(): void {
    this.face.release();
  }

  /** Where a target is right now in the rig's frame, for automated tests; null while it cannot be pressed. */
  targetPosition(target: MenuTarget): number[] | null {
    const r = this.widgets.find((w) => w.target === target)?.rect;
    if (!r || !this.anchor.open) return null;
    const { group, mesh } = this.face;
    group.updateMatrix();
    mesh.updateMatrix();
    const u = (r.x + r.w / 2) / QUICK_W;
    const v = (r.y + r.h / 2) / QUICK_H;
    return new THREE.Vector3(u - 0.5, 0.5 - v, 0).applyMatrix4(mesh.matrix).applyMatrix4(group.matrix).toArray();
  }

  dispose(): void {
    this.face.dispose();
    this.anchor.dispose();
  }

  private widgetAt(x: number, y: number): Widget | null {
    return this.widgets.find((w) => w.target !== undefined && x >= w.rect.x && x <= w.rect.x + w.rect.w && y >= w.rect.y && y <= w.rect.y + w.rect.h) ?? null;
  }

  private act(target: MenuTarget): void {
    const action = actionOf(target);
    if (action === 'select') this.selecting = !this.selecting;
    else {
      this.problem = this.source?.run(action, this.selecting) ?? '';
      this.problemSec = PROBLEM_SEC;
    }
    this.look();
  }

  /** A key that repeats acts as the trigger goes down, and again for as long as it stays on it. */
  private holdKey(target: MenuTarget) {
    if (!REPEATS.has(actionOf(target) as QuickAction)) return null;
    this.act(target);
    this.held = { target, wait: HELD_DELAY_SEC };
    let dist = 1;
    return {
      move: (at: { x: number; y: number; dist: number } | null): number => {
        if (!at || this.widgetAt(at.x, at.y)?.target !== target) this.held = null;
        else dist = at.dist;
        return dist;
      },
      release: (): void => {
        this.held = null;
      },
    };
  }

  private repeat(dtSec: number): void {
    if (!this.held) return;
    this.held.wait -= dtSec;
    if (this.held.wait > 0) return;
    this.held.wait = HELD_EVERY_SEC;
    this.act(this.held.target);
  }

  /** Asks where the actions go, and paints what changed. */
  private look(): void {
    if (!this.source) return;
    this.lookSec = LOOK_SEC;
    this.view = this.source.view(ACTIONS);
    const widgets = quickWidgets(this.view, this.selecting, this.problem);
    const key = widgets.map(widgetKey).join('|');
    this.widgets = widgets;
    this.face.paint(key, (ctx) => {
      paintPanel(ctx, QUICK_W, QUICK_H, { x: 0, y: 0, edge: PALETTE.edge });
      paintWidgets(ctx, widgets, painters, { hover: null, pressed: null });
    });
  }
}

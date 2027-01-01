/**
 * The small menu a gizmo opens beside itself: a window (window.ts) with who sees the thing first, then
 * what the thing itself offers (movable.ts), with the menus under it on pages of their own.
 */
import * as THREE from 'three';
import { Button, Divider, Label, Row, Slider, Toggle, Window, type UiContent, type UiElement } from './elements.ts';
import type { Movable, ThingOption } from './movable.ts';
import type { Measure } from './text.ts';
import { WINDOW_M, WINDOW_PX } from './theme.ts';
import { UiWindow } from './window.ts';

const WIDTH_PX = 600;
/** Its letters are as large to the eye as a window's at this distance, from nearer or further. */
const READ_AT_M = 1.15;
const SIZES = [0.7, 3.5] as const;
/** Between the gizmo and the menu's near edge, and how much nearer the player the menu stands. */
const BESIDE_M = 0.1;
const NEARER_M = 0.12;

/** Whether a control has something to do shows on it, so it is part of what was shown; what it does is not. */
const presence = (_key: string, value: unknown): unknown => (typeof value === 'function' ? true : value);

function sharingElements({ sharing, private: own }: Movable): UiElement[] {
  if (own) return [Label('Only you see this.')];
  if (sharing === 'both' || sharing === 'seen') return [{ type: 'Toggle', label: 'Shared', on: true, key: 'share' }, Label('You both see this.')];
  const shared = sharing.shared();
  const toggle = Toggle(shared ? 'Shared' : 'Private', shared, (on) => sharing.set(on));
  return [{ ...toggle, key: 'share' } as UiElement, Label(shared ? 'Your friend sees this.' : 'Only you see this.')];
}

/** What the menu does of its own for a press: go to a page, or put itself away. */
export interface MenuActions {
  open(id: string): void;
  back(): void;
  close(): void;
}

const INERT: MenuActions = { open: () => {}, back: () => {}, close: () => {} };

function element(option: ThingOption, actions: MenuActions): UiElement {
  if (option.kind === 'note') return Label(option.label);
  if (option.kind === 'menu') return { ...Button(`${option.label} ›`, () => actions.open(option.id)), key: option.id } as UiElement;
  if (option.kind === 'button') {
    const { press, closes, on, icon } = option;
    const pressed = press && closes ? () => (press(), actions.close()) : press;
    return { ...Button(option.label, pressed, option.style), key: option.id, ...(on ? { on } : {}), ...(icon ? { icon } : {}) } as UiElement;
  }
  if (option.kind === 'toggle') return { ...Toggle(option.label, option.value, option.set), key: option.id } as UiElement;
  return {
    ...Slider(option.label, option.value, option.min, option.max, option.set),
    key: option.id,
    ...(option.step === undefined ? {} : { step: option.step }),
    ...(option.shown === undefined ? {} : { shown: option.shown }),
  } as UiElement;
}

function elementsOf(own: readonly ThingOption[], actions: MenuActions): UiElement[] {
  const elements: UiElement[] = [];
  for (let i = 0; i < own.length; i++) {
    const option = own[i]!;
    const row = option.kind === 'button' ? option.row : undefined;
    if (row === undefined) {
      elements.push(element(option, actions));
      continue;
    }
    const beside = own.slice(i).findIndex((o) => o.kind !== 'button' || o.row !== row);
    const end = beside < 0 ? own.length : i + beside;
    elements.push(Row(own.slice(i, end).map((o) => element(o, actions))));
    i = end - 1;
  }
  return elements;
}

/** `path`: the ids of the menus gone into. One that is no longer offered is left again. */
export function menuContent(thing: Movable, path: readonly string[] = [], actions: MenuActions = INERT): UiContent {
  let own = thing.options?.() ?? [];
  const names: string[] = [];
  for (const id of path) {
    const under = own.find((o) => o.kind === 'menu' && o.id === id);
    if (under?.kind !== 'menu') break;
    names.push(under.label);
    own = under.options;
  }
  const elements = elementsOf(own, actions);
  if (names.length > 0) {
    const back = { ...Button('‹ Back', () => actions.back()), key: 'back' } as UiElement;
    return Window(`${thing.title} · ${names.join(' · ')}`, [back, Divider(), ...elements]);
  }
  return Window(thing.title, [...sharingElements(thing), ...(elements.length > 0 ? [Divider(), ...elements] : [])]);
}

export class OptionsMenu {
  private readonly window: UiWindow;
  private signature = '';
  /** The menus gone into. */
  private readonly path: string[] = [];
  /** Its upper edge stays here as its pages make it taller or shorter. */
  private topY = 0;
  private readonly actions: MenuActions;

  constructor(
    thing: Movable,
    /** Where the gizmo is, and the player's head, in the room. */
    at: THREE.Vector3,
    head: THREE.Vector3,
    close: () => void,
    measure?: Measure,
  ) {
    this.actions = { open: (id) => void this.path.push(id), back: () => void this.path.pop(), close };
    const distance = Math.hypot(at.x - head.x, at.z - head.z);
    const scale = Math.min(SIZES[1], Math.max(SIZES[0], distance / READ_AT_M));
    this.window = new UiWindow({
      ...(measure ? { measure } : {}),
      widthPx: WIDTH_PX,
      metresPerPx: (WINDOW_M / WINDOW_PX) * scale,
      resizable: false,
      onClose: close,
    });
    this.refresh(thing);
    this.place(at, head, scale);
  }

  get group(): THREE.Group {
    return this.window.group;
  }

  /** Beside the gizmo, to the right as the player sees it, its top about level with it, and turned to them. */
  private place(at: THREE.Vector3, head: THREE.Vector3, scale: number): void {
    const forward = new THREE.Vector3(at.x - head.x, 0, at.z - head.z);
    if (forward.lengthSq() < 1e-6) forward.set(0, 0, -1);
    const distance = forward.length();
    forward.divideScalar(distance);
    const right = new THREE.Vector3(-forward.z, 0, forward.x);
    const spot = at.clone().addScaledVector(right, this.window.widthM / 2 + BESIDE_M * scale);
    spot.addScaledVector(forward, -Math.min(NEARER_M * scale, distance / 2));
    spot.y = Math.max(this.window.heightM / 2, at.y + 0.08 * scale - this.window.heightM / 2);
    this.window.placeAt(spot, head);
    this.topY = spot.y + this.window.heightM / 2;
  }

  /** Once a frame: shows how the thing stands now, painting only what changed. */
  refresh(thing: Movable): void {
    const content = menuContent(thing, this.path, this.actions);
    const signature = JSON.stringify(content, presence);
    if (signature !== this.signature) {
      this.signature = signature;
      this.window.setContent(content);
      if (this.topY > 0) this.window.group.position.y = Math.max(this.window.heightM / 2, this.topY - this.window.heightM / 2);
    }
    // It follows nothing, so where the head is does not matter.
    this.window.update(this.window.group.position);
  }

  intersect(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    return this.window.intersect(origin, direction);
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

  dispose(): void {
    this.window.dispose();
  }
}

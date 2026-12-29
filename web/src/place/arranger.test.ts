import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { isControlMessage, type PlacementItem } from '../protocol/packets.ts';
import { roughMeasure } from '../ui/fonts.ts';
import { windowMovable, type Movable, type ThingOption } from '../ui/movable.ts';
import { menuContent } from '../ui/optionsMenu.ts';
import { Window } from '../ui/elements.ts';
import { UiWindow } from '../ui/window.ts';
import { Arranger } from './arranger.ts';
import { furniture } from './movables.ts';
import { PlacementBook } from './placements.ts';

const HEAD = new THREE.Vector3(0, 1.5, 2);
const toward = (x: number, y: number, z: number): THREE.Vector3 => new THREE.Vector3(x, y, z).sub(HEAD).normalize();

function setupWith(movables: () => readonly Movable[]) {
  const book = new PlacementBook();
  const sent: Array<{ item: PlacementItem; done: boolean }> = [];
  const arranger = new Arranger({ book, movables, moved: (item, done) => sent.push({ item, done }), head: () => HEAD, measure: roughMeasure });
  let now = 0;
  const point = (direction: THREE.Vector3, ms = 100): number | null => {
    const distance = arranger.aim('right', HEAD, direction);
    arranger.update((now += ms));
    return distance;
  };
  const wait = (ms: number): void => arranger.update((now += ms));
  return { book, arranger, sent, point, wait };
}

/** A 1 × 2 m panel standing 2 m ahead: its handle is at (0, 2.14, 0). */
function setup(options?: () => readonly ThingOption[]) {
  const object = new THREE.Group();
  const box = new THREE.Box3(new THREE.Vector3(-0.5, 0, -0.05), new THREE.Vector3(0.5, 2, 0.05));
  const movable = furniture('board', 'Board', object, new THREE.Vector3(), box, undefined, options);
  const made = setupWith(() => [movable]);
  /** Points at the thing, then at the gizmo that brings. */
  const atGizmo = (): void => {
    made.point(toward(0, 1, 0));
    made.point(toward(0, 2.14, 0));
  };
  return { object, movable, atGizmo, ...made };
}

/** A window of the player's own, 2 m ahead. */
function setupWindow() {
  const window = new UiWindow({ measure: roughMeasure, onClose: () => {} });
  window.setContent(Window('Mine', []));
  window.placeAt(new THREE.Vector3(0, 1.4, 0), HEAD);
  let shared = false;
  const movable = windowMovable(window, {
    key: 'window:mine',
    title: () => 'Mine',
    sharing: { shared: () => shared, set: (on) => (shared = on) },
    options: () => [],
  });
  const made = setupWith(() => [movable]);
  const top = (): THREE.Vector3 => {
    const at = movable.top(new THREE.Vector3());
    return toward(at.x, at.y + 0.14, at.z);
  };
  const atGizmo = (): void => {
    made.point(toward(0, 1.4, 0));
    made.point(top());
  };
  return { window, movable, top, atGizmo, shared: () => shared, ...made };
}

describe('the gizmo', () => {
  it('takes a panel by the grip anywhere on its face, and carries it until the grip is let go', () => {
    const { arranger, window, point } = setupWindow();
    const direction = toward(0.1, 1.4, 0);
    const dist = window.intersect(HEAD, direction)!;
    expect(point(direction)).toBeNull();
    expect(arranger.grip('right', HEAD, direction, dist)).toBe(true);
    const before = window.group.position.clone();
    point(toward(0.8, 1.4, 0));
    expect(window.group.position.x).toBeGreaterThan(before.x + 0.3);
    expect(arranger.release('right', 'right')).toBe(true);
    expect(arranger.isHolding('right')).toBe(false);
  });

  it('leaves the grip to a screen that uses it, also where another panel crosses it', () => {
    const window = setupWindow();
    const clicked: Movable = { ...window.movable, key: 'screen:clicked', face: () => null };
    const { arranger } = setupWith(() => [window.movable, clicked]);
    const direction = toward(0, 1.4, 0);
    expect(arranger.grip('right', HEAD, direction, window.window.intersect(HEAD, direction)!)).toBe(false);
  });

  it('leaves the grip to what is in front of a panel, and to what is moved by its gizmo only', () => {
    const own = setupWindow();
    const direction = toward(0, 1.4, 0);
    expect(own.arranger.grip('right', HEAD, direction, own.window.intersect(HEAD, direction)! - 0.5)).toBe(false);
    const thing = setup();
    expect(thing.arranger.grip('right', HEAD, toward(0, 1, 0), thing.movable.intersect(HEAD, toward(0, 1, 0))!)).toBe(false);
  });

  it('shows for what is pointed at, and takes it only by the gizmo', () => {
    const { arranger, point } = setup();
    expect(point(toward(0, 1, 0))).toBeNull();
    expect(arranger.press('right', 'right')).toBe(false);
    expect(point(toward(0, 2.14, 0))).toBeGreaterThan(1.9);
    expect(arranger.press('right', 'right')).toBe(true);
    expect(arranger.isHolding('right')).toBe(true);
    expect(arranger.release('right', 'right')).toBe(true);
    expect(arranger.isHolding('right')).toBe(false);
    expect(arranger.release('right', 'right')).toBe(false);
  });

  it('stays while a still pointer is on it, and goes a while after the ray has left the thing', () => {
    const { arranger, atGizmo, point, wait } = setup();
    const visible = (): boolean => arranger.group.children.some((c) => c.type === 'Group' && c.visible);
    atGizmo();
    wait(10_000);
    expect(visible()).toBe(true);
    point(toward(-2, 0, 0));
    wait(10_000);
    expect(visible()).toBe(false);
  });

  it('does not move a thing by a controller’s trigger, which opens its menu and closes it again', () => {
    const { object, arranger, atGizmo, point } = setup();
    atGizmo();
    expect(arranger.press('right', 'left')).toBe(true);
    expect([arranger.isHolding('right'), arranger.menuFor]).toEqual([false, 'board']);
    point(toward(1, 2.14, 0));
    expect(object.position.length()).toBe(0);
    expect(arranger.release('right', 'left')).toBe(true);
    atGizmo();
    arranger.press('right', 'left');
    expect(arranger.menuFor).toBeNull();
  });

  it('closes the menu on a press elsewhere, which that press still does', () => {
    const { arranger, atGizmo, point } = setup();
    atGizmo();
    arranger.press('right', 'left');
    arranger.release('right', 'left');
    point(toward(-2, 0, 0));
    expect(arranger.press('right', 'left')).toBe(false);
    expect(arranger.menuFor).toBeNull();
  });

  it('presses what is in the menu, and closes it when the thing goes', () => {
    const close = vi.fn();
    let there = true;
    const object = new THREE.Group();
    const box = new THREE.Box3(new THREE.Vector3(-0.5, 0, -0.05), new THREE.Vector3(0.5, 2, 0.05));
    const movable = furniture('board', 'Board', object, new THREE.Vector3(), box, undefined, () => [{ kind: 'button', id: 'close', label: 'Close', press: close }]);
    const { arranger, point, wait } = setupWith(() => (there ? [movable] : []));
    point(toward(0, 1, 0));
    point(toward(0, 2.14, 0));
    arranger.press('right', 'left');
    arranger.release('right', 'left');
    const menu = arranger.group.children.at(-1)!;
    // Down the menu until its button answers.
    arranger.group.updateMatrixWorld(true);
    for (let dy = 0.4; dy > -0.4 && close.mock.calls.length === 0; dy -= 0.01) {
      const at = menu.position.clone().setY(menu.position.y + dy);
      if (point(toward(at.x, at.y, at.z)) === null || arranger.menuFor === null) continue;
      if (arranger.press('right', 'left')) arranger.release('right', 'left');
    }
    expect(close).toHaveBeenCalled();
    there = false;
    wait(100);
    expect(arranger.menuFor).toBeNull();
  });

  it('does not jump when taken, follows the ray, and stands on the floor when low', () => {
    const { object, arranger, book, sent, point, atGizmo } = setup();
    atGizmo();
    arranger.press('right', 'right');
    point(toward(0, 2.14, 0));
    expect(object.position.length()).toBeLessThan(0.01);
    point(toward(1, 1.2, 0));
    expect(object.position.x).toBeGreaterThan(0.5);
    expect(object.position.y).toBe(0);
    point(toward(0, 3.5, 0));
    expect(object.position.y).toBeGreaterThan(0.5);
    arranger.release('right', 'right');
    expect(sent.at(-1)!.done).toBe(true);
    expect(book.get('board')!.pos[1]).toBeCloseTo(object.position.y);
    expect(isControlMessage({ type: 'placement', peer_id: 0, items: [sent.at(-1)!.item] })).toBe(true);
  });

  it('turns with the stick sideways, and leaves the stick alone when nothing is carried', () => {
    const { object, arranger, point, atGizmo } = setup();
    expect(arranger.stick('right', 1, 0, 0.5)).toBe(false);
    atGizmo();
    arranger.press('right', 'right');
    expect(arranger.stick('right', 1, 0, 0.5)).toBe(true);
    point(toward(0, 2.14, 0));
    expect(object.rotation.y).toBeCloseTo(-0.9);
    const before = object.position.z;
    arranger.stick('right', 0, -1, 0.5);
    point(toward(0, 2.14, 0));
    expect(object.position.z).toBeLessThan(before);
  });

  it('shows what is pointed at from inside another thing, such as with a hand over the table', () => {
    const box = new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1));
    const around = new THREE.Group();
    around.position.set(0, 0, 2);
    const ahead = new THREE.Group();
    const movables = [furniture('desk', 'Desk', around, new THREE.Vector3(), box), furniture('board', 'Board', ahead, new THREE.Vector3(), box)];
    const { point } = setupWith(() => movables);
    point(toward(0, 1, 0));
    expect(point(toward(0, 2.14, 0))).not.toBeNull();
  });

  it('puts furniture where the record has it', () => {
    const { object, arranger, book } = setup();
    book.set('board', [1, 0, -1], 1);
    arranger.apply();
    expect(object.position.toArray()).toEqual([1, 0, -1]);
    expect(object.rotation.y).toBeCloseTo(1);
  });
});

describe('a gizmo a hand is on', () => {
  it('does not make its thing jump as it is taken, wherever the hand’s ray points', () => {
    const { object, arranger, wait } = setup();
    const hand = new THREE.Vector3(0.05, 2.1, 0);
    arranger.setLocalHand('right', hand, false);
    const aim = (): void => {
      arranger.aim('right', hand, new THREE.Vector3(1, 0, 0));
      wait(100);
    };
    aim();
    expect(arranger.press('right', 'right')).toBe(true);
    aim();
    expect(object.position.length()).toBeLessThan(0.01);
  });
});

describe('a window of the player’s own, by its gizmo', () => {
  it('keeps facing them, and where it stands is neither recorded nor told', () => {
    const { window, arranger, book, sent, point, atGizmo, top } = setupWindow();
    atGizmo();
    arranger.press('right', 'right');
    point(top());
    expect(window.group.position.distanceTo(new THREE.Vector3(0, 1.4, 0))).toBeLessThan(0.01);
    point(toward(1.5, 1.8, 0));
    expect(window.group.position.x).toBeGreaterThan(1);
    // Turned towards the head, which the stick sideways does not change.
    const yaw = Math.atan2(HEAD.x - window.group.position.x, HEAD.z - window.group.position.z);
    expect(window.group.rotation.y).toBeCloseTo(yaw, 3);
    arranger.stick('right', 1, 0, 0.5);
    point(toward(1.5, 1.8, 0));
    expect(window.group.rotation.y).toBeCloseTo(yaw, 3);
    arranger.release('right', 'right');
    expect([book.all(), sent]).toEqual([[], []]);
  });

  it('is carried on by the press that pulled it into the room, until that press ends', () => {
    const { window, arranger, point } = setupWindow();
    const at = window.group.position.clone();
    // Nothing pulled, nothing carried.
    arranger.pull(null);
    expect(arranger.carry('right', HEAD, at)).toBe(false);
    arranger.pull('window:mine');
    expect(arranger.carry('right', HEAD, new THREE.Vector3(0, 1.8, 0))).toBe(true);
    expect(arranger.isHolding('right')).toBe(true);
    point(toward(1.5, 1.8, 0));
    expect(window.group.position.x).toBeGreaterThan(at.x + 1);
    expect(arranger.release('right', 'left')).toBe(true);
    expect(arranger.isHolding('right')).toBe(false);
  });

  it('opens its menu on a short pinch of a bare hand, and follows one that moves', () => {
    const { window, arranger, point, wait, atGizmo } = setupWindow();
    arranger.setLocalHand('right', new THREE.Vector3(0.3, 1, 1.7), true);
    atGizmo();
    const at = window.group.position.clone();
    arranger.press('right', 'left');
    wait(100);
    arranger.release('right', 'left');
    expect([arranger.menuFor, window.group.position.equals(at)]).toEqual(['window:mine', true]);
    arranger.releaseAll();
    atGizmo();
    arranger.press('right', 'left');
    // What the hand moved by to show it means to is not a jump of the window.
    point(toward(0.4, 1.8, 0));
    expect(window.group.position.equals(at)).toBe(true);
    point(toward(1, 2, 0));
    wait(700);
    arranger.release('right', 'left');
    expect([arranger.menuFor, window.group.position.equals(at)]).toEqual([null, false]);
  });

  it('is not moved by a long pinch that stays where it is, and opens nothing', () => {
    const { window, arranger, wait, atGizmo } = setupWindow();
    arranger.setLocalHand('right', new THREE.Vector3(0.3, 1, 1.7), true);
    atGizmo();
    const at = window.group.position.clone();
    arranger.press('right', 'left');
    wait(900);
    arranger.release('right', 'left');
    expect([arranger.menuFor, window.group.position.equals(at)]).toEqual([null, true]);
  });
});

describe('the gizmo under a mouse', () => {
  /** As `setup`, pointed at by the mouse. */
  function mouse() {
    const made = setup();
    let now = 0;
    const point = (direction: THREE.Vector3, ms = 100): void => {
      made.arranger.aim('flat', HEAD, direction);
      made.arranger.update((now += ms));
    };
    const onGizmo = (): void => {
      point(toward(0, 1, 0));
      point(toward(0, 2.14, 0));
    };
    return { ...made, point, onGizmo };
  }

  it('opens the menu on a click of either button, and puts it away on the next', () => {
    const { object, arranger, onGizmo } = mouse();
    for (const button of ['left', 'right'] as const) {
      onGizmo();
      arranger.press('flat', button);
      arranger.release('flat', button);
      expect(arranger.menuFor).toBe('board');
      onGizmo();
      arranger.press('flat', button);
      arranger.release('flat', button);
      expect(arranger.menuFor).toBeNull();
    }
    expect(object.position.length()).toBe(0);
  });

  it('moves the thing when dragged', () => {
    const { object, arranger, point, onGizmo } = mouse();
    onGizmo();
    arranger.press('flat', 'left');
    // The first movement says that it is to move; from there on it follows.
    point(toward(0.4, 2, 0));
    point(toward(1, 1.2, 0));
    arranger.release('flat', 'left');
    expect(object.position.x).toBeGreaterThan(0.5);
    expect(arranger.menuFor).toBeNull();
  });
});

describe('a gizmo with a sign', () => {
  /** A thing 2 m ahead that wears a sign, as an agent does. */
  function signed() {
    const object = new THREE.Group();
    const box = new THREE.Box3(new THREE.Vector3(-0.2, 1, -0.05), new THREE.Vector3(0.2, 1.4, 0.05));
    let standing = true;
    const opened = vi.fn();
    const movable: Movable = {
      ...furniture('board', 'Agent', object, new THREE.Vector3(), box),
      lift: 0,
      top: (out) => out.set(0, 1.8, 0),
      sign: () => ({ glyph: 'talk', color: '#ffffff', standing }),
      opened,
    };
    const made = setupWith(() => [movable]);
    const worn = (): number => made.arranger.group.children.filter((c) => c.userData.look && c.visible).length;
    return { ...made, opened, worn, hide: () => (standing = false) };
  }

  it('stands with nothing pointing at it, and is taken where it stands', () => {
    const { arranger, point, wait, worn, hide } = signed();
    wait(100);
    expect(worn()).toBe(1);
    expect(point(toward(0, 1.8, 0))).toBeGreaterThan(1.9);
    // The one the pointer has, and no second one in the same place.
    expect(worn()).toBe(1);
    expect(arranger.press('right', 'right')).toBe(true);
    arranger.release('right', 'right');
    hide();
    point(toward(-2, 0, 0));
    wait(10_000);
    expect(worn()).toBe(0);
  });

  it('opens its menu for a fingertip, which a press on it then leaves open', () => {
    const { arranger, opened, wait } = signed();
    wait(100);
    arranger.toggleMenu('board');
    expect([arranger.menuFor, opened.mock.calls.length]).toEqual(['board', 1]);
    arranger.setLocalHand('right', new THREE.Vector3(0, 1.8, 0), false);
    arranger.press('right', 'left');
    arranger.release('right', 'left');
    expect(arranger.menuFor).toBe('board');
    arranger.toggleMenu('board');
    expect(arranger.menuFor).toBeNull();
  });
});

describe('the menu of a gizmo', () => {
  const parts = (movable: Movable) => JSON.parse(JSON.stringify(menuContent(movable))) as { children: Array<{ type: string; label?: string; on?: boolean; text?: string }> };

  it('has sharing first: locked on for what both see anyway, a switch for one player’s own', () => {
    const both = parts(setup().movable).children;
    expect(both.map((e) => e.label ?? e.text)).toEqual(['Shared', 'You both see this.']);
    const own = parts(setupWindow().movable).children;
    expect(own.map((e) => e.label ?? e.text)).toEqual(['Private', 'Only you see this.']);
  });

  it('has the menus under it on pages of their own, with the way back', () => {
    const { movable } = setup(() => [{ kind: 'menu', id: 'more', label: 'More', options: [{ kind: 'note', id: 'n', label: 'Under here.' }] }]);
    const words = (path: string[]): unknown[] => (menuContent(movable, path) as unknown as { children: Array<{ type: string; label?: string; text?: string }> }).children.map((e) => e.label ?? e.text ?? e.type);
    expect(words([])).toEqual(['Shared', 'You both see this.', 'Divider', 'More ›']);
    expect(words(['more'])).toEqual(['‹ Back', 'Divider', 'Under here.']);
    // One that is gone is left again.
    expect(words(['gone'])).toEqual(words([]));
  });
});

describe('PlacementBook', () => {
  it('keeps the later entry, and outranks what it replaces whatever the clocks say', () => {
    const book = new PlacementBook();
    expect(book.merge([{ key: 'desk', at: 5000, pos: [1, 0, 1], yaw: 0 }])).toBe(true);
    expect(book.merge([{ key: 'desk', at: 4000, pos: [2, 0, 2], yaw: 0 }])).toBe(false);
    expect(book.set('desk', [3, 0, 3], 0, undefined, 100).at).toBe(5001);
    book.set('desk', null, 0);
    expect(book.get('desk')).toBeNull();
  });

  it('survives a reload and keeps things within reach', () => {
    const data = new Map<string, string>();
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
    new PlacementBook(storage).set('board', [99, -3, 0], 0);
    expect(new PlacementBook(storage).get('board')!.pos).toEqual([8, 0, 0]);
  });
});

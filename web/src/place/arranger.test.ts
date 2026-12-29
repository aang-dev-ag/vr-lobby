import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { isControlMessage, type PlacementItem } from '../protocol/packets.ts';
import { Arranger } from './arranger.ts';
import { furniture } from './movables.ts';
import { PlacementBook } from './placements.ts';

const HEAD = new THREE.Vector3(0, 1.5, 2);
const toward = (x: number, y: number, z: number): THREE.Vector3 => new THREE.Vector3(x, y, z).sub(HEAD).normalize();

/** A 1 × 2 m panel standing 2 m ahead: its handle is at (0, 2.14, 0). */
function setup() {
  const object = new THREE.Group();
  const box = new THREE.Box3(new THREE.Vector3(-0.5, 0, -0.05), new THREE.Vector3(0.5, 2, 0.05));
  const movable = furniture('board', object, new THREE.Vector3(), box);
  const book = new PlacementBook();
  const sent: Array<{ item: PlacementItem; done: boolean }> = [];
  const arranger = new Arranger({ book, movables: () => [movable], moved: (item, done) => sent.push({ item, done }) });
  let now = 0;
  const point = (direction: THREE.Vector3): number | null => {
    arranger.look('right', HEAD, direction);
    const distance = arranger.aim('right', HEAD, direction);
    arranger.update((now += 100));
    return distance;
  };
  return { object, book, arranger, sent, point };
}

describe('Arranger', () => {
  it('shows a handle for what is pointed at, and takes it only by the handle', () => {
    const { arranger, point } = setup();
    expect(point(toward(0, 1, 0))).toBeNull();
    expect(arranger.press('right')).toBe(false);
    expect(point(toward(0, 2.14, 0))).toBeGreaterThan(1.9);
    expect(arranger.press('right')).toBe(true);
    expect(arranger.isHolding('right')).toBe(true);
  });

  it('does not jump when taken, follows the ray, and stands on the floor when low', () => {
    const { object, arranger, book, sent, point } = setup();
    point(toward(0, 1, 0));
    point(toward(0, 2.14, 0));
    arranger.press('right');
    point(toward(0, 2.14, 0));
    expect(object.position.length()).toBeLessThan(0.01);
    point(toward(1, 1.2, 0));
    expect(object.position.x).toBeGreaterThan(0.5);
    expect(object.position.y).toBe(0);
    point(toward(0, 3.5, 0));
    expect(object.position.y).toBeGreaterThan(0.5);
    arranger.release('right');
    expect(sent.at(-1)!.done).toBe(true);
    expect(book.get('board')!.pos[1]).toBeCloseTo(object.position.y);
    expect(isControlMessage({ type: 'placement', peer_id: 0, items: [sent.at(-1)!.item] })).toBe(true);
  });

  it('turns with the stick sideways, and leaves the stick alone when nothing is carried', () => {
    const { object, arranger, point } = setup();
    expect(arranger.stick('right', 1, 0, 0.5)).toBe(false);
    point(toward(0, 1, 0));
    point(toward(0, 2.14, 0));
    arranger.press('right');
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
    const movables = [furniture('desk', around, new THREE.Vector3(), box), furniture('board', ahead, new THREE.Vector3(), box)];
    const arranger = new Arranger({ book: new PlacementBook(), movables: () => movables, moved: () => {} });
    arranger.look('right', HEAD, toward(0, 1, 0));
    arranger.look('right', HEAD, toward(0, 2.14, 0));
    expect(arranger.aim('right', HEAD, toward(0, 2.14, 0))).not.toBeNull();
  });

  it('puts furniture where the record has it', () => {
    const { object, arranger, book } = setup();
    book.set('board', [1, 0, -1], 1);
    arranger.apply();
    expect(object.position.toArray()).toEqual([1, 0, -1]);
    expect(object.rotation.y).toBeCloseTo(1);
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

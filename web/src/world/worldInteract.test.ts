import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import type { SceneInteractable } from '../scene/types.ts';
import { createFakeStore, encodeFake } from './fakeStore.testhelper.ts';
import { distanceToShape, rayToShape } from './shapeMath.ts';
import { ThrowEstimator, WorldInteract, combineInteractables } from './worldInteract.ts';
import { createWorldRuntime } from './worldRuntime.ts';
import { WorldView } from './worldView.ts';

const DT = 1 / 72;
const NO_TURN = new THREE.Quaternion();
const v = (x: number, y: number, z: number): THREE.Vector3 => new THREE.Vector3(x, y, z);

describe('shape maths', () => {
  const box = { kind: 'box' as const, size: [2, 0.2, 0.2] };
  const quarter: QuatTuple = [0, Math.SQRT1_2, 0, Math.SQRT1_2];

  it('hits turned boxes and balls with a ray', () => {
    expect(rayToShape([0, 0, 5], [0, 0, -1], box, 1, [0, 0, 0], [0, 0, 0, 1])).toBeCloseTo(4.9);
    expect(rayToShape([0, 0, 5], [0, 0, -1], box, 1, [0, 0, 0], quarter)).toBeCloseTo(4);
    expect(rayToShape([0.5, 0, 5], [0, 0, -1], box, 1, [0, 0, 0], quarter)).toBe(-1);
    const ball = { kind: 'sphere' as const, size: [0.01] };
    expect(rayToShape([0.02, 0, 1], [0, 0, -1], ball, 1, [0, 0, 0], [0, 0, 0, 1])).toBe(-1);
    expect(rayToShape([0.02, 0, 1], [0, 0, -1], ball, 1, [0, 0, 0], [0, 0, 0, 1], 0.03)).toBeGreaterThan(0.9);
  });

  it('measures the distance to a surface', () => {
    expect(distanceToShape([0, 0, 1.5], box, 1, [0, 0, 0], quarter)).toBeCloseTo(0.5);
    expect(distanceToShape([0, 0, 0], box, 1, [0, 0, 0], quarter)).toBeLessThan(0);
    expect(distanceToShape([0, 1, 0], { kind: 'sphere', size: [0.1] }, 2, [0, 0, 0], quarter)).toBeCloseTo(0.8);
  });
});

describe('ThrowEstimator', () => {
  const lin: Vec3Tuple = [0, 0, 0];
  const ang: Vec3Tuple = [0, 0, 0];

  it('finds the speed and spin of steady motion', () => {
    const t = new ThrowEstimator();
    for (let i = 0; i <= 10; i++) {
      const s = i * 0.01;
      t.push(1000 + i * 10, [2 * s, 1, -3 * s], [0, Math.sin(s * 2), 0, Math.cos(s * 2)]);
    }
    t.estimate(1100, lin, ang);
    expect(lin[0]).toBeCloseTo(2);
    expect(lin[1]).toBeCloseTo(0);
    expect(lin[2]).toBeCloseTo(-3);
    expect(ang[1]).toBeCloseTo(4);
  });

  it('looks only at the last 100 ms, evens out noise, and is zero for a hand that stopped', () => {
    const t = new ThrowEstimator();
    for (let i = 0; i < 40; i++) {
      const x = i < 20 ? 0 : (i - 20) * 0.02;
      t.push(1000 + i * 10, [x + (i % 2) * 0.001, 0, 0], [0, 0, 0, 1]);
    }
    t.estimate(1390, lin, ang);
    expect(lin[0]).toBeGreaterThan(1.9);
    expect(lin[0]).toBeLessThan(2.1);
    t.estimate(1600, lin, ang);
    expect(lin).toEqual([0, 0, 0]);
  });

  it('caps a tracking glitch', () => {
    const t = new ThrowEstimator();
    t.push(1000, [0, 0, 0], [0, 0, 0, 1]);
    t.push(1010, [5, 0, 0], [0, 0, 0, 1]);
    t.estimate(1010, lin, ang);
    expect(lin[0]).toBeCloseTo(20);
  });
});

async function makeRoom() {
  const store = createFakeStore(0);
  const view = new WorldView({ store });
  const runtime = createWorldRuntime({ store, localPeerId: 0, encodeStates: encodeFake, sendState: () => {}, view });
  const interact = new WorldInteract({ store, runtime, view });
  let now = 1000;
  const frame = (n = 1, each?: (i: number) => void): void => {
    for (let i = 0; i < n; i++) {
      now += DT * 1000;
      each?.(i);
      interact.update(DT, now);
      runtime.step(DT, now);
      view.update(DT, v(0, 1.6, 2));
    }
  };
  // The engine is fetched, which takes longer in the first test.
  await vi.waitFor(() => {
    frame();
    expect(runtime.engine).toBe('simple');
  });
  const ball = store.spawn({
    id: 'ball',
    pos: [0, 0.1, -2],
    shape: { kind: 'sphere', size: [0.1] },
    body: { type: 'dynamic' },
    grabbable: true,
  });
  return { store, view, runtime, interact, frame, ball };
}

const names = (store: ReturnType<typeof createFakeStore>): string[] =>
  store.emitted.map((e) => e.event.name).filter((n) => n !== 'contact');

describe('WorldInteract', () => {
  it('takes what the hand touches and throws it with the speed of the hand', async () => {
    const { store, interact, frame, ball } = await makeRoom();
    interact.setLocalHand('right', v(0, 0.24, -2), NO_TURN);
    expect(interact.aim('right', v(0, 0.24, -2), v(1, 0, 0))).toBe(0);
    expect(interact.focus('right')).toBe('ball');
    expect(interact.press('right')).toBe(true);
    let z = -2;
    frame(20, () => interact.setLocalHand('right', v(0, 0.24 + 1.2, (z -= 3 * DT)), NO_TURN));
    expect(ball.pos[2]).toBeCloseTo(z);
    expect(ball.pos[1]).toBeCloseTo(1.3);
    interact.release('right');
    const from = ball.pos[2];
    frame(18);
    expect(from - ball.pos[2]).toBeGreaterThan(0.6);
    expect(from - ball.pos[2]).toBeLessThan(0.85);
    expect(names(store)).toEqual(['grab', 'release']);
    expect(store.emitted.find((e) => e.event.name === 'release')).toMatchObject({ forward: true, event: { id: 'ball', peer_id: 0 } });
  });

  it('pulls what the ray is on to the hand, and drops it without a throw on releaseAll', async () => {
    const { interact, frame, ball } = await makeRoom();
    interact.setLocalHand('left', v(0, 1, 0), NO_TURN);
    const down = v(0, -0.9, -2).normalize();
    expect(interact.aim('left', v(0, 1, 0), down)).toBeCloseTo(2.09, 1);
    expect(interact.press('left')).toBe(true);
    frame(60);
    expect(ball.pos[1]).toBeCloseTo(1.03, 1);
    expect(ball.pos[2]).toBeGreaterThan(-0.25);
    expect(interact.aim('left', v(0, 1, 0), down)).toBeNull();
    interact.releaseAll();
    const [x, , z] = ball.pos;
    frame(90);
    expect(ball.pos[1]).toBeLessThan(0.2);
    expect(Math.hypot(ball.pos[0] - x, ball.pos[2] - z)).toBeLessThan(0.01);
  });

  it('does not grab through a wall, but looks through a sensor', async () => {
    const { store, interact } = await makeRoom();
    const shape = { kind: 'box' as const, size: [1, 1, 0.1] };
    store.spawn({ id: 'zone', pos: [0, 0.1, -1.5], shape, body: { type: 'fixed', sensor: true } });
    expect(interact.aim('flat', v(0, 0.1, 0), v(0, 0, -1))).toBeCloseTo(1.9);
    store.spawn({ id: 'wall', pos: [0, 0.1, -1], shape, body: { type: 'fixed' } });
    expect(interact.aim('flat', v(0, 0.1, 0), v(0, 0, -1))).toBeNull();
    expect(interact.press('flat')).toBe(false);
  });

  it('carries with the mouse and lets go on a second click', async () => {
    const { store, interact, frame, ball } = await makeRoom();
    interact.aim('flat', v(0, 0.1, 0), v(0, 0, -1));
    expect(interact.press('flat')).toBe(true);
    const side = v(1, 0.5, -1).normalize();
    frame(40, () => expect(interact.aim('flat', v(0, 0.1, 0), side)).toBeCloseTo(2));
    expect(ball.pos[0]).toBeCloseTo(2 * side.x, 2);
    expect(interact.press('flat')).toBe(true);
    expect(interact.isHolding('flat')).toBe(false);
    expect(names(store)).toEqual(['grab', 'release']);
    frame(100);
    expect(ball.pos[1]).toBeLessThan(0.2);
  });

  it('says that a held thing is used when the other button of that hand goes down, and where it is', async () => {
    const { store, interact, frame } = await makeRoom();
    interact.setLocalHand('right', v(0, 0.24, -2), NO_TURN);
    expect(interact.press('right')).toBe(true);
    frame(2);
    expect(names(store)).toEqual(['grab']);
    expect(interact.press('right')).toBe(true);
    expect(names(store)).toEqual(['grab', 'use']);
    const { event, forward } = store.emitted.at(-1)!;
    expect(forward).toBe(true);
    expect(event).toMatchObject({ id: 'ball', peer_id: 0 });
    expect(event.data!.z).toBeCloseTo(-2);
    expect(event.data!.qw).toBeCloseTo(1);
    expect(interact.isHolding('right')).toBe(true);
  });

  it('remembers what the mouse rested on when it leaves to type, but not what it passed over', async () => {
    const { store, interact, frame } = await makeRoom();
    const eye = v(0, 0.1, 0);
    const [ahead, right, up] = [v(0, 0, -1), v(1, 0, 0), v(0, 1, 0)];
    store.spawn({ id: 'wall', pos: [2, 0.1, 0], shape: { kind: 'box', size: [0.1, 1, 1] } });
    const start = 1000;
    interact.aim('flat', eye, right); // Not grabbable, and can still be talked about.
    frame(20);
    interact.aim('flat', eye, ahead);
    frame(3);
    interact.aim('flat', eye, up);
    interact.clearAim('flat');
    frame(5);
    expect(interact.focus('flat')).toBeNull();
    expect(interact.recentlyPointedAt(start)).toBe('wall');
    expect(interact.recentlyPointedAt(start + 60_000)).toBeNull();
    store.remove('wall');
    expect(interact.recentlyPointedAt(start)).toBeNull();
  });

  it('passes from one hand to the other, and gives up what the friend takes', async () => {
    const { store, interact, runtime, frame } = await makeRoom();
    interact.setLocalHand('left', v(0, 0.2, -2), NO_TURN);
    interact.setLocalHand('right', v(0.12, 0.1, -2), NO_TURN);
    interact.press('left');
    frame(2);
    interact.press('right');
    expect([interact.isHolding('left'), interact.isHolding('right')]).toEqual([false, true]);
    store.handleMessage({ type: 'world_own', id: 'ball', peer_id: 1, seq: 99 });
    expect(runtime.isHeld('ball')).toBe(false);
    frame();
    expect(interact.isHolding('right')).toBe(false);
  });
});

describe('WorldView', () => {
  it('follows the store and frees what it no longer shows', async () => {
    const { store, view } = await makeRoom();
    const object = view.objectFor('ball')!;
    // An opaque ball is drawn in a batch, not by a mesh of its own.
    const mesh = view.group.children.find((child) => child instanceof THREE.InstancedMesh) as THREE.Mesh<
      THREE.BufferGeometry,
      THREE.MeshStandardMaterial
    >;
    expect(mesh.material.transparent).toBe(false);
    store.spawn({ id: 'other', shape: { kind: 'sphere', size: [0.3] }, material: { opacity: 0.4 } });
    const other = view.objectFor('other')!.children[0] as typeof mesh;
    expect(other.geometry).toBe(mesh.geometry);
    expect(other.material.transparent).toBe(true);
    const freed = vi.fn();
    mesh.geometry.addEventListener('dispose', freed);
    store.update('ball', { pos: [1, 2, 3], shape: { kind: 'box', size: [1, 2, 3] } });
    expect(object.position.toArray()).toEqual([1, 2, 3]);
    expect(freed).not.toHaveBeenCalled();
    store.remove('other');
    expect(freed).toHaveBeenCalledOnce();
    expect(view.pick(v(1, 2, 10), v(0, 0, -1))).toEqual({ id: 'ball', distance: 5.5 });
    view.dispose();
    expect(view.group.children).toHaveLength(0);
  });
});

describe('combineInteractables', () => {
  const make = (distance: number | null, takes = true) => ({
    aim: vi.fn<SceneInteractable['aim']>(() => distance),
    clearAim: vi.fn(),
    setLocalHand: vi.fn(),
    press: vi.fn(() => takes),
    release: vi.fn(),
    releaseAll: vi.fn(),
  });

  it('gives aim and press to the nearest, and the hand to whoever took it', () => {
    const near = make(1);
    const far = make(2);
    const both = combineInteractables(far, near);
    expect(both.aim('left', v(0, 0, 0), v(0, 0, -1))).toBe(1);
    expect(far.clearAim).toHaveBeenCalledWith('left');
    expect(both.press('left')).toBe(true);
    expect(far.press).not.toHaveBeenCalled();
    near.aim.mockReturnValue(null);
    expect(both.aim('left', v(0, 0, 0), v(0, 0, -1))).toBeNull();
    both.release('left');
    expect(both.aim('left', v(0, 0, 0), v(0, 0, -1))).toBe(2);
  });

  it('asks each in turn without an aim, and does not tie the mouse to one', () => {
    const a = make(null, false);
    const b = make(null, true);
    const both = combineInteractables(a, b);
    expect(both.press('flat')).toBe(true);
    a.aim.mockReturnValue(3);
    expect(both.aim('flat', v(0, 0, 0), v(0, 0, -1))).toBe(3);
  });
});

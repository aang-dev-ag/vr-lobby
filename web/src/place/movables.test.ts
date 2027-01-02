import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { DESK_BOUNDS, DESK_PIVOT } from '../games/gameDesk.ts';
import { createFakeStore, encodeFake } from '../world/fakeStore.testhelper.ts';
import { createWorldRuntime } from '../world/worldRuntime.ts';
import { WorldView } from '../world/worldView.ts';
import { buildThings, type Thing } from '../world/prototypes/build.ts';
import * as make from '../world/prototypes/builders.ts';
import { groupTag, isArrangeable } from '../world/sets.ts';
import { furniture, groupMovable, INSIDE_DIST_M, replace, worldMovable } from './movables.ts';
import { PlacementBook } from './placements.ts';
import { createRoomArranger } from './roomArranger.ts';

async function makeRoom() {
  const store = createFakeStore(0);
  const view = new WorldView({ store });
  const runtime = createWorldRuntime({ store, localPeerId: 0, encodeStates: encodeFake, sendState: () => {}, view });
  let now = 1000;
  const frame = (n = 30): void => {
    for (let i = 0; i < n; i++) {
      now += 1000 / 72;
      runtime.step(1 / 72, now);
      view.update(1 / 72, new THREE.Vector3(0, 1.6, 2));
    }
  };
  await new Promise((resolve) => setTimeout(resolve, 5));
  const book = new PlacementBook();
  return { store, view, runtime, book, frame };
}

// Not grabbable, and no body: what an agent builds as scenery.
const PILLAR = { id: 'pillar', pos: [0, 0.5, 0] as [number, number, number], shape: { kind: 'box' as const, size: [0.2, 1, 0.2] } };

describe('the game table', () => {
  const { width, height, depth } = DESK_BOUNDS;
  const box = new THREE.Box3(new THREE.Vector3(-width / 2, 0, -depth / 2), new THREE.Vector3(width / 2, height, depth / 2));
  const table = furniture('desk', 'Game table', new THREE.Group(), new THREE.Vector3(...DESK_PIVOT), box);
  const hand = new THREE.Vector3(-0.33, 1.14, 1.67);
  const reach = (to: THREE.Vector3): number | null => table.intersect(hand, to.clone().sub(hand).normalize());

  it('does not take the pointer from what hangs low over it', () => {
    const menu = new THREE.Vector3(-0.32, 0.97, 1.05);
    const dist = reach(menu);
    expect(dist === null || dist > hand.distanceTo(menu)).toBe(true);
  });

  it('is pointed at by its top', () => {
    const top = new THREE.Vector3(-0.32, 0.92, 1.2);
    expect(reach(top)).toBeCloseTo(hand.distanceTo(top));
  });
});

describe('a thing of the agent world', () => {
  it('has a handle only when it is scenery, not when it is played with', () => {
    expect(isArrangeable({})).toBe(true);
    expect(isArrangeable({ body: { type: 'fixed' } })).toBe(true);
    expect(isArrangeable({ grabbable: true })).toBe(false);
    expect(isArrangeable({ body: { type: 'dynamic' } })).toBe(false);
    expect(isArrangeable({ body: { type: 'kinematic' } })).toBe(false);
    expect(isArrangeable({ body: { type: 'fixed', sensor: true } })).toBe(false);
  });

  it('is moved and turned whether or not it can be picked up, and goes there when made again', async () => {
    const { store, view, runtime, book, frame } = await makeRoom();
    store.spawn({ ...PILLAR });
    frame();
    const movable = worldMovable('pillar', { store, runtime, view, book });
    expect(movable.intersect(new THREE.Vector3(0, 0.5, 2), new THREE.Vector3(0, 0, -1))).toBeCloseTo(1.9);
    expect(movable.base(new THREE.Vector3()).y).toBeCloseTo(0);
    expect(movable.grab!()).toBe(true);
    movable.moveTo(new THREE.Vector3(1, 0, -1), 1);
    frame();
    movable.drop!();
    frame();
    const moved = store.get('pillar')!;
    expect(moved.pos[0]).toBeCloseTo(1);
    expect(moved.pos[1]).toBeCloseTo(0.5);
    expect(moved.rot[1]).toBeCloseTo(Math.sin(0.5));

    book.set('world:pillar', [1, 0, -1], 1, [0, 0.5, 0]);
    store.remove('pillar');
    store.spawn({ ...PILLAR });
    replace([store.get('pillar')!], { store, book });
    expect(store.get('pillar')!.pos).toEqual([1, 0.5, -1]);
  });
});

describe('a thing that makes sound', () => {
  const sound = { asset: 'a'.repeat(64) };
  const ids = (movable: { options?(): readonly { id: string }[] }): string[] => (movable.options?.() ?? []).map((o) => o.id);

  it('has a mute button and a volume slider in its menu, one that does not has neither', async () => {
    const { store, view, runtime, book, frame } = await makeRoom();
    store.spawn({ ...PILLAR });
    store.spawn({ ...PILLAR, id: 'bell', sound });
    frame();
    expect(ids(worldMovable('pillar', { store, runtime, view, book }))).toEqual([]);
    expect(ids(worldMovable('bell', { store, runtime, view, book }))).toEqual(['sound-mute', 'sound-volume']);
  });

  it('stands over a set that is all played with, which has a gizmo for its sound alone', async () => {
    const { store, view, runtime, book, frame } = await makeRoom();
    store.spawn({ id: 'horn', pos: [1, 1, -1], grabbable: true, tags: ['g-horns'], shape: { kind: 'box', size: [0.2, 0.2, 0.2] }, sound });
    frame();
    const movable = groupMovable('g-horns', [store.get('horn')!], { store, runtime, view, book });
    expect(ids(movable)).toEqual(['sound-mute', 'sound-volume']);
    const top = movable.top(new THREE.Vector3());
    expect([top.x, top.z]).toEqual([1, -1]);
    expect(Number.isFinite(top.y)).toBe(true);
  });

  it('exposes volume, profile and local bypass options for audio zones', async () => {
    const { store, view, runtime, book, frame } = await makeRoom();
    let bypassed = false;
    const zoneBypass = { get: () => bypassed, set: (on: boolean) => (bypassed = on) };
    store.spawn({
      id: 'quiet',
      pos: [0, 1, 0],
      shape: { kind: 'cylinder', size: [1, 2] },
      audio_zone: { profile: 'muffled', gain: 0.2 },
    });
    frame();
    const movable = worldMovable('quiet', { store, runtime, view, book, zoneBypass });
    const opts = movable.options!();
    expect(opts.map((o) => o.id)).toEqual(['zone-note', 'zone-gain', 'zone-profile', 'zone-mute-mic', 'zone-bypass']);
    const slider = opts.find((o) => o.id === 'zone-gain');
    if (slider?.kind === 'slider') slider.set(0);
    expect(store.get('quiet')?.audio_zone).toEqual({ profile: 'muffled', gain: 0 });
    const menu = opts.find((o) => o.id === 'zone-profile');
    if (menu?.kind === 'menu') {
      const cat = menu.options.find((o) => o.id === 'zone-profile-cathedral');
      if (cat?.kind === 'button') cat.press?.();
    }
    expect(store.get('quiet')?.audio_zone).toEqual({ profile: 'cathedral', gain: 0 });
    const muteMic = opts.find((o) => o.id === 'zone-mute-mic');
    if (muteMic?.kind === 'toggle') muteMic.set?.(true);
    expect(store.get('quiet')?.audio_zone).toEqual({ profile: 'cathedral', gain: 0, mute_mic: true });
    const toggle = opts.find((o) => o.id === 'zone-bypass');
    if (toggle?.kind === 'toggle') toggle.set?.(true);
    expect(bypassed).toBe(true);
  });
});

describe('what was built as one set', () => {
  const lane = (): Thing[] => [
    { name: 'sign', specs: make.sign([1, 0, 0], 'Bowling') },
    { name: 'stand', specs: make.table([0, 0, 0], 0.4) },
    { name: 'ball', specs: make.ball([0, make.TABLE_HEIGHT_M, 0]) },
  ];

  it('is moved by one gizmo, scenery and ball together, and goes there when built again', async () => {
    const { store, view, runtime, book, frame } = await makeRoom();
    buildThings(store, lane(), 'bowling');
    frame();
    const members = [...store.entities()];
    expect(new Set(members.map(groupTag))).toEqual(new Set(['g-bowling']));
    const movable = groupMovable('g-bowling', members, { store, runtime, view, book });
    expect(movable.title).toBe('Bowling');
    // Above the middle of the whole lane, not above any one thing of it.
    expect(movable.top(new THREE.Vector3()).x).toBeGreaterThan(0.3);
    const before = new Map(members.map((e) => [e.id, [...e.pos]]));
    const from = movable.base(new THREE.Vector3());
    expect(from.y).toBeCloseTo(0);

    expect(movable.grab!()).toBe(true);
    movable.moveTo(from.clone().add(new THREE.Vector3(0, 0, -2)), 0);
    frame(1);
    movable.drop!();
    for (const e of members) {
      expect(e.pos[0]).toBeCloseTo(before.get(e.id)![0]!, 1);
      expect(e.pos[2]).toBeCloseTo(before.get(e.id)![2]! - 2, 1);
    }

    book.set('group:g-bowling', [from.x, from.y, from.z - 2], 0, from.toArray());
    buildThings(store, lane(), 'bowling');
    replace([...store.entities()], { store, book });
    for (const e of store.entities()) expect(e.pos[2]).toBeCloseTo(before.get(e.id)![2]! - 2);
  });

  it('spawned one at a time stays where it is spawned, rather than come apart', async () => {
    const { store, book } = await makeRoom();
    const part = (id: string, x: number) => store.spawn({ ...PILLAR, id, pos: [x, 0.5, 0], tags: ['g-stall'] });
    book.set('group:g-stall', [0, 0, -2], 0, [0, 0, 0]);
    replace([part('a', 0)], { store, book });
    replace([part('b', 1)], { store, book });
    expect([...store.entities()].map((e) => e.pos[2])).toEqual([0, 0]);
  });

  it('keeps its set when one thing of it is built again', async () => {
    const { store } = await makeRoom();
    buildThings(store, lane(), 'bowling');
    buildThings(store, [{ name: 'ball', specs: make.ball([0, 1, 0]) }]);
    expect(groupTag(store.get('ball')!)).toBe('g-bowling');
  });
});

describe('a group of a hundred things and more', () => {
  const COUNT = 105;
  const DOWN = new THREE.Vector3(0, 0, -1);
  const AWAY = new THREE.Vector3(0, 1, 0);

  /** Posts 0.2 m wide and 1 m tall, 15 to a row, a metre apart. */
  async function playground() {
    const room = await makeRoom();
    for (let i = 0; i < COUNT; i++) {
      room.store.spawn({ ...PILLAR, id: `post-${String(i).padStart(3, '0')}`, pos: [i % 15, 0.5, -Math.floor(i / 15)], tags: ['g-playground'] });
    }
    room.frame();
    return room;
  }

  it('works its boxes out once, and again only after a member has changed', async () => {
    const { store, view, runtime, book, frame } = await playground();
    const movable = groupMovable('g-playground', [...store.entities()], { store, runtime, view, book });
    const boxes = vi.spyOn(THREE.Box3.prototype, 'setFromCenterAndSize');
    try {
      const out = new THREE.Vector3();
      expect(movable.top(out).toArray()).toEqual([expect.closeTo(7), expect.closeTo(1), expect.closeTo(-3)]);
      expect(movable.base(out).toArray()).toEqual([expect.closeTo(0), expect.closeTo(0), expect.closeTo(0)]);
      for (let i = 0; i < 50; i++) {
        movable.top(out);
        movable.intersect(new THREE.Vector3(0, 0.5, 2), DOWN);
      }
      expect(boxes).toHaveBeenCalledTimes(COUNT);

      // The nearest of the row, from outside; from inside; over the posts but through the whole; and nowhere near.
      expect(movable.intersect(new THREE.Vector3(0, 0.5, 2), DOWN)).toBeCloseTo(1.9);
      expect(movable.intersect(new THREE.Vector3(3, 0.5, -2), AWAY)).toBe(INSIDE_DIST_M);
      expect(movable.intersect(new THREE.Vector3(0.5, 0.5, 2), DOWN)).toBeNull();
      expect(movable.intersect(new THREE.Vector3(0, 0.5, 2), AWAY)).toBeNull();

      store.update('post-000', { pos: [-4, 2.5, 0] });
      frame(1);
      boxes.mockClear();
      expect(movable.intersect(new THREE.Vector3(-4, 2.5, 2), DOWN)).toBeCloseTo(1.9);
      expect(movable.intersect(new THREE.Vector3(0, 0.5, 2), DOWN)).toBeCloseTo(2.9);
      expect(movable.base(out).toArray()).toEqual([expect.closeTo(-4), expect.closeTo(0), expect.closeTo(0)]);
      expect(movable.top(out).x).toBeCloseTo(5);
      expect(boxes).toHaveBeenCalledTimes(COUNT);

      // Turned and resized in place.
      store.update('post-001', { rot: [0, 0, Math.SQRT1_2, Math.SQRT1_2], scale: 2 });
      frame(1);
      expect(movable.intersect(new THREE.Vector3(1.9, 0.5, 2), DOWN)).toBeCloseTo(1.8);
      store.remove('post-002');
      // The ray goes on to the one in the row behind.
      expect(movable.intersect(new THREE.Vector3(2, 0.95, 2), DOWN)).toBeCloseTo(2.9);
    } finally {
      boxes.mockRestore();
    }
  });

  it('looks at no member while nothing has changed', async () => {
    const { store, view, runtime, book } = await playground();
    const members = [...store.entities()];
    const movable = groupMovable('g-playground', members, { store, runtime, view, book });
    const out = new THREE.Vector3();
    const from = new THREE.Vector3(0, 0.5, 2);
    movable.top(out);
    const get = vi.spyOn(store, 'get');
    const objectFor = vi.spyOn(view, 'objectFor');
    const askOften = (): void => {
      for (let i = 0; i < 100; i++) {
        movable.top(out);
        movable.intersect(from, DOWN);
      }
    };
    askOften();
    expect(get).not.toHaveBeenCalled();
    expect(objectFor).not.toHaveBeenCalled();

    // Moved in the view alone, as physics does: seen at the next call, and only that one looks.
    view.setPose('post-000', [0, 0.5, 1], [0, 0, 0, 1]);
    expect(movable.intersect(from, DOWN)).toBeCloseTo(0.9);
    expect(get).toHaveBeenCalled();
    get.mockClear();
    objectFor.mockClear();
    askOften();
    expect(get).not.toHaveBeenCalled();
    expect(objectFor).not.toHaveBeenCalled();

    // One member fewer, with the revision as it was.
    const [first] = members.splice(0, 1);
    expect(first!.id).toBe('post-000');
    // The ray goes on to the one in the row behind.
    expect(movable.intersect(from, DOWN)).toBeCloseTo(2.9);
    expect(get).toHaveBeenCalled();
  });

  it('has its room read once, however often the gizmo asks, until something comes, goes or changes kind', async () => {
    const { store, view, runtime, book, frame } = await playground();
    const subscribed = new Set<unknown>();
    const listen = store.subscribe.bind(store);
    store.subscribe = (listener) => {
      subscribed.add(listener);
      const stop = listen(listener);
      return () => {
        subscribed.delete(listener);
        stop();
      };
    };
    const read = vi.spyOn(store, 'entities');
    const head = new THREE.Vector3(0, 1.5, 2);
    let asked = 0;
    const arranger = createRoomArranger(
      {
        storage: { getItem: () => null, setItem: () => {} },
        scene: { scene: new THREE.Scene(), getListenerPose: () => ({ pos: head, forward: DOWN }) as never },
        desk: { group: new THREE.Group() } as never,
        deskShown: () => false,
        putDeskAway: () => {},
        own: () => (asked++, []),
        board: () => null,
        localPeerId: () => 0,
        world: () => ({ store, runtime, view }),
        onGrab: () => {},
        send: () => {},
      },
      book,
      () => {},
    );
    const toPost = new THREE.Vector3(0, 0.5, 0).sub(head).normalize();
    arranger.setLocalHand('right', new THREE.Vector3(0, 1, 1), false);
    const frameOf = (now: number): void => {
      asked = 0;
      arranger.aim('right', head, toPost);
      arranger.update(now);
      expect(asked).toBe(2);
    };
    for (let i = 1; i <= 20; i++) frameOf(i * 14);
    expect(read).toHaveBeenCalledTimes(1);
    expect(arranger.press('right', 'left')).toBe(false);

    // Moved: the same things, so the room is not read again.
    store.update('post-000', { pos: [0, 0.5, 0.5] });
    frame(1);
    frameOf(300);
    expect(read).toHaveBeenCalledTimes(1);

    const changes = [
      () => store.spawn({ ...PILLAR, id: 'lone' }),
      () => store.update('lone', { tags: ['g-other'] }),
      () => store.update('lone', { grabbable: true }),
      () => store.remove('lone'),
      () => store.clear(),
    ];
    changes.forEach((change, i) => {
      change();
      frameOf(400 + i * 14);
      expect(read).toHaveBeenCalledTimes(2 + i);
    });

    expect(subscribed.size).toBe(1);
    arranger.dispose();
    expect(subscribed.size).toBe(0);
  });
});

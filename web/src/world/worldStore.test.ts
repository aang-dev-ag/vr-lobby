import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORLD_FEW_ENTITIES_HELD,
  WORLD_MAX_ENTITIES,
  WORLD_MAX_ENTITIES_HELD,
  WORLD_MAX_REV,
  WORLD_MAX_REV_JUMP,
  WORLD_MAX_TOMBSTONES,
  WORLD_NID_GUEST_MIN,
  WORLD_NID_HOST_MAX,
  WorldError,
  type EntityPatch,
  type WorldChange,
  type WorldEntity,
  type WorldMessage,
  type WorldStore,
} from './types.ts';
import { announceEngines, createWorldStore, peerEngines, restoreWorld, snapshotWorld } from './worldStore.ts';

const sphere = { kind: 'sphere' as const, size: [0.2] };

interface Side {
  store: WorldStore;
  /** Sent and not delivered yet. */
  out: WorldMessage[];
  changes: WorldChange[];
}

function makeSide(localPeerId: number): Side {
  const out: WorldMessage[] = [];
  const store = createWorldStore({
    localPeerId,
    engines: () => ['none', 'simple'],
    send: (msg) => out.push(structuredClone(msg)),
  });
  const changes: WorldChange[] = [];
  store.subscribe((c) => changes.push(c));
  return { store, out, changes };
}

/** Delivers what is in flight, both ways, until nothing is left. */
function deliver(a: Side, b: Side): void {
  while (a.out.length || b.out.length) {
    const fromA = a.out.splice(0);
    const fromB = b.out.splice(0);
    for (const msg of fromA) b.store.handleMessage(msg);
    for (const msg of fromB) a.store.handleMessage(msg);
  }
}

function connect(host: Side, guest: Side): void {
  host.store.peerOpened();
  guest.store.peerOpened();
  deliver(host, guest);
}

function connected(): { host: Side; guest: Side } {
  const host = makeSide(0);
  const guest = makeSide(1);
  connect(host, guest);
  host.changes.length = 0;
  guest.changes.length = 0;
  return { host, guest };
}

function byId(a: WorldEntity, b: WorldEntity): number {
  return a.id < b.id ? -1 : 1;
}

function world(side: Side): unknown {
  return { physics: side.store.physics, entities: [...side.store.entities()].sort(byId) };
}

/** Everything the two sides must agree on for later changes to turn out the same. */
function stampsOf(side: Side): unknown {
  const { stamps, physics_stamp, clear_stamp, own_seqs } = snapshotWorld(side.store);
  return { stamps, physics_stamp, clear_stamp, own_seqs };
}

function expectSame(a: Side, b: Side, what?: string): void {
  expect(world(b), what).toEqual(world(a));
  expect(stampsOf(b), what).toEqual(stampsOf(a));
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof WorldError) return err.code;
    throw err;
  }
  return 'no error';
}

afterEach(() => vi.restoreAllMocks());

describe('local changes', () => {
  it('fills in defaults and generates ids that the two sides cannot share', () => {
    const host = makeSide(0).store;
    const guest = makeSide(1).store;
    expect(host.spawn({ shape: sphere })).toEqual({
      id: 'sphere-1', nid: 1, creator: 0, owner: 0, pos: [0, 1, 0], rot: [0, 0, 0, 1], shape: sphere,
    });
    expect(host.spawn({}).id).toBe('entity-1');
    expect(host.spawn({ shape: sphere }).id).toBe('sphere-3');
    expect(guest.spawn({ shape: sphere })).toMatchObject({ id: 'sphere-2', nid: WORLD_NID_GUEST_MIN, creator: 1 });
  });

  it('throws errors with a code', () => {
    const { store } = makeSide(0);
    store.spawn({ id: 'ball', shape: sphere, body: { type: 'dynamic' } });
    expect(codeOf(() => store.spawn({ id: 'ball' }))).toBe('exists');
    expect(codeOf(() => store.update('nope', {}))).toBe('not_found');
    expect(codeOf(() => store.update('ball', { pos: [0, 99, 0] }))).toBe('invalid');
    expect(codeOf(() => store.update('ball', { shape: null }))).toBe('invalid');
    expect(codeOf(() => store.setPhysics({ engine: 'warp', gravity: [0, 0, 0] }))).toBe('invalid');
    expect(codeOf(() => store.emit({ name: 'Bad Name' }))).toBe('invalid');
    expect(store.get('ball')).toMatchObject({ pos: [0, 1, 0], shape: sphere });
    expect(store.remove('nope')).toBe(false);
    expect(store.claim('nope')).toBe(false);
  });

  it('stops at the entity cap', () => {
    const { store } = makeSide(0);
    for (let i = 0; i < WORLD_MAX_ENTITIES; i++) store.spawn({});
    expect(codeOf(() => store.spawn({}))).toBe('limit');
    store.remove('entity-1');
    expect(codeOf(() => store.spawn({}))).toBe('no error');
  });

  it('reuses a freed nid only once the range has run out', () => {
    const { store } = makeSide(0);
    const kept = store.spawn({ id: 'kept' });
    store.remove(store.spawn({ id: 'x' }).id);
    expect(store.spawn({ id: 'x' }).nid).toBe(3);
    restoreWorld(store, { ...snapshotWorld(store), next_nid: WORLD_NID_HOST_MAX });
    expect(store.spawn({}).nid).toBe(WORLD_NID_HOST_MAX);
    expect(kept.nid).toBe(1);
    expect(store.spawn({}).nid).toBe(2);
  });

  it('patches in place, removes components on null and does not store velocities', () => {
    const { store, changes } = makeSide(0);
    const ball = store.spawn({ shape: sphere, label: { text: 'hi' }, tags: ['a'] });
    const patch = { pos: [1, 2, 3] as [number, number, number], label: null, scale: 2, linvel: [0, 5, 0] as [number, number, number] };
    expect(store.update(ball.id, patch)).toBe(ball);
    expect(ball).toEqual({
      id: 'sphere-1', nid: 1, creator: 0, owner: 0, pos: [1, 2, 3], rot: [0, 0, 0, 1], shape: sphere, scale: 2, tags: ['a'],
    });
    expect('label' in ball).toBe(false);
    expect(changes.at(-1)).toEqual({ kind: 'update', entity: ball, patch, remote: false });
  });

  it('stores poses from the simulation silently and keeps them valid', () => {
    const { host, guest } = connected();
    const ball = host.store.spawn({ shape: sphere });
    deliver(host, guest);
    host.changes.length = 0;
    host.store.setPose(ball.id, [1, -400, 2], [0, 0, 0, 2]);
    expect(ball).toMatchObject({ pos: [1, -30, 2], rot: [0, 0, 0, 1] });
    host.store.setPose(ball.id, [NaN, 0, 0], [0, 0, 0, 1]);
    expect(ball.pos).toEqual([1, -30, 2]);
    expect(host.changes).toEqual([]);
    expect(host.out).toEqual([]);
  });

  it('keeps going when a listener fails', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { host, guest } = connected();
    host.store.subscribe(() => {
      throw new Error('broken view');
    });
    host.store.spawn({ id: 'ball' });
    deliver(host, guest);
    expect(guest.store.get('ball')).toBeDefined();
    expect(error).toHaveBeenCalled();
  });

  it('keeps changes and messages in order when a listener changes the world', () => {
    const host = makeSide(0);
    const seen: string[] = [];
    host.store.subscribe((c) => {
      if (c.kind === 'spawn') host.store.remove(c.entity.id);
    });
    host.store.subscribe((c) => seen.push(c.kind));
    const guest = makeSide(1);
    connect(host, guest);
    seen.length = 0;
    host.store.spawn({});
    expect(seen).toEqual(['spawn', 'remove']);
    expect(host.out.map((m) => m.type)).toEqual(['world_spawn', 'world_remove']);
  });
});

describe('replication', () => {
  it('carries spawn, update and remove to the other side, marked remote, without an echo', () => {
    const { host, guest } = connected();
    host.store.spawn({ id: 'ball', shape: sphere, body: { type: 'dynamic' }, material: { color: '#ff0000' } });
    host.store.update('ball', { pos: [1, 1, 1], linvel: [0, 3, 0], material: null });
    deliver(host, guest);
    expect(world(guest)).toEqual(world(host));
    expect(guest.changes.map((c) => c.kind)).toEqual(['spawn', 'update']);
    expect(guest.changes.at(-1)).toMatchObject({ remote: true, patch: { linvel: [0, 3, 0] } });

    guest.store.update('ball', { grabbable: true });
    deliver(host, guest);
    expect(host.store.get('ball')?.grabbable).toBe(true);
    guest.store.remove('ball');
    deliver(host, guest);
    expect(host.store.size).toBe(0);
    expect(host.store.getByNid(1)).toBeUndefined();
    expect(host.changes.at(-1)).toMatchObject({ kind: 'remove', remote: true });
  });

  it('carries physics, and events only when forwarded', () => {
    const { host, guest } = connected();
    guest.store.setPhysics({ engine: 'none', gravity: [0, 0, 0] });
    host.store.emit({ name: 'contact', id: 'a' });
    host.store.emit({ name: 'goal', data: { score: 1 } }, true);
    deliver(host, guest);
    expect(host.store.physics).toEqual({ engine: 'none', gravity: [0, 0, 0] });
    expect(host.changes.filter((c) => c.kind === 'event')).toHaveLength(2);
    expect(guest.changes.filter((c) => c.kind === 'event')).toEqual([
      { kind: 'event', event: { name: 'goal', data: { score: 1 } }, remote: true },
    ]);
  });

  it('clear empties both sides and keeps the physics', () => {
    const { host, guest } = connected();
    host.store.setPhysics({ engine: 'none', gravity: [0, 1, 0] });
    host.store.spawn({});
    guest.store.spawn({});
    deliver(host, guest);
    expect(guest.store.size).toBe(2);
    guest.store.clear();
    deliver(host, guest);
    expect(host.store.size).toBe(0);
    expect(world(host)).toEqual(world(guest));
    expect(host.store.physics.engine).toBe('none');
    expect(host.changes.some((c) => c.kind === 'reset' && c.remote)).toBe(true);
  });

  it('settles the same id used by both at once on the host\'s entity', () => {
    const { host, guest } = connected();
    host.store.spawn({ id: 'goal', pos: [1, 0, 0] });
    guest.store.spawn({ id: 'goal', pos: [2, 0, 0] });
    deliver(host, guest);
    expect(world(guest)).toEqual(world(host));
    expect(host.store.get('goal')).toMatchObject({ creator: 0, pos: [1, 0, 0] });
    expect(guest.changes.map((c) => c.kind)).toEqual(['spawn', 'remove', 'spawn']);
    expect(guest.store.getByNid(WORLD_NID_GUEST_MIN)).toBeUndefined();
  });

  it('drops invalid messages and unknown ids without a change', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { host } = connected();
    const ball = host.store.spawn({ id: 'ball', shape: sphere, body: { type: 'dynamic' } });
    host.changes.length = 0;
    for (const msg of [
      null,
      'x',
      { type: 'world_update', rev: 99, id: 'ball', nid: ball.nid, patch: { pos: [0, 1e9, 0] } },
      { type: 'world_update', rev: 99, id: 'ghost', nid: 9, patch: { pos: [0, 0, 0] } },
      { type: 'world_remove', rev: 99, id: 'ghost' },
      { type: 'world_own', id: 'ghost', nid: 9, peer_id: 1, seq: 1 },
      { type: 'world_own', id: 'ball', nid: 9, peer_id: 1, seq: 1 },
      // A nid that another entity already has.
      { type: 'world_spawn', rev: 99, entity: { ...ball, id: 'twin' } },
    ]) {
      host.store.handleMessage(msg);
    }
    expect(host.changes).toEqual([]);
    expect(host.store.size).toBe(1);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('keeps both worlds the same when both sides reach the cap at once, and stops there', () => {
    const { host, guest } = connected();
    for (let i = 0; i < WORLD_MAX_ENTITIES; i++) {
      host.store.spawn({});
      guest.store.spawn({});
    }
    deliver(host, guest);
    expect(host.store.size).toBe(WORLD_MAX_ENTITIES_HELD);
    expectSame(host, guest);
    expect(codeOf(() => host.store.spawn({}))).toBe('limit');
    host.store.handleMessage({
      type: 'world_spawn',
      rev: 9999,
      entity: { id: 'extra', nid: 50000, creator: 1, owner: 1, pos: [0, 0, 0], rot: [0, 0, 0, 1] },
    });
    expect(host.store.get('extra')).toBeUndefined();
    guest.store.peerClosed();
    const fresh = makeSide(0);
    connect(fresh, guest);
    expect(fresh.store.size).toBe(WORLD_MAX_ENTITIES_HELD);
  });
});

describe('ownership', () => {
  it('moves with a claim', () => {
    const { host, guest } = connected();
    const ball = host.store.spawn({ id: 'ball' });
    deliver(host, guest);
    expect(guest.store.claim('ball')).toBe(true);
    deliver(host, guest);
    expect(ball).toMatchObject({ creator: 0, owner: 1 });
    expect(host.changes.at(-1)).toEqual({ kind: 'owner', entity: ball, previous: 0 });
  });

  it('gives a simultaneous claim to the host, and a later one to whoever made it', () => {
    const { host, guest } = connected();
    host.store.spawn({ id: 'ball' });
    deliver(host, guest);
    host.store.claim('ball');
    guest.store.claim('ball');
    deliver(host, guest);
    expect([host, guest].map((s) => s.store.get('ball')?.owner)).toEqual([0, 0]);

    // The guest has claimed twice before the host's single claim arrives.
    guest.store.claim('ball');
    guest.store.claim('ball');
    host.store.claim('ball');
    deliver(host, guest);
    expect([host, guest].map((s) => s.store.get('ball')?.owner)).toEqual([1, 1]);
  });

  it('falls to the side that is left when the peer goes', () => {
    const { host, guest } = connected();
    guest.store.spawn({ id: 'ball' });
    deliver(host, guest);
    host.store.peerClosed();
    expect(host.store.get('ball')).toMatchObject({ creator: 1, owner: 0 });
    expect(host.changes.at(-1)).toMatchObject({ kind: 'owner', previous: 1 });
  });
});

describe('joining', () => {
  it('sends nothing but the hello until the peer answers', () => {
    const host = makeSide(0);
    host.store.spawn({});
    host.store.peerOpened();
    host.store.spawn({});
    host.store.peerOpened();
    expect(host.out).toEqual([
      { type: 'world_hello', v: 1, peer_id: 0, engines: ['none', 'simple'], entities: 1, many: true, audio_zones: true, audio_zones_mic: true },
    ]);
    expect(peerEngines(host.store)).toBeNull();
  });

  it('gives the guest the host\'s world, whatever the guest had', () => {
    const host = makeSide(0);
    const guest = makeSide(1);
    host.store.setPhysics({ engine: 'none', gravity: [0, 0, 0] });
    host.store.spawn({ id: 'mine' });
    guest.store.spawn({ id: 'old' });
    guest.store.spawn({ id: 'older' });
    connect(host, guest);
    expect([...guest.store.entities()].map((e) => e.id)).toEqual(['mine']);
    expect(world(guest)).toEqual(world(host));
    expect(peerEngines(guest.store)).toEqual(['none', 'simple']);
    guest.store.spawn({ id: 'new' });
    deliver(host, guest);
    expect(host.store.get('new')).toBeDefined();
  });

  it('gives a host that came back empty the guest\'s world', () => {
    const { host: before, guest } = connected();
    before.store.spawn({ id: 'ball' });
    deliver(before, guest);
    guest.store.claim('ball');
    guest.store.peerClosed();
    guest.out.length = 0;
    const host = makeSide(0);
    connect(host, guest);
    expect(world(host)).toEqual(world(guest));
    expect(host.store.get('ball')).toMatchObject({ creator: 0, owner: 1, nid: 1 });
    // The nid it handed out in its earlier life is taken.
    expect(host.store.spawn({}).nid).toBe(2);
    // Ownership counts from the same point on both sides again.
    host.store.claim('ball');
    deliver(host, guest);
    expect(guest.store.get('ball')?.owner).toBe(0);
  });

  it('works when everything is delivered at once and the hello comes before the open event', () => {
    for (const [first, second] of [[0, 1], [1, 0]]) {
      const stores: WorldStore[] = [];
      for (const id of [0, 1]) {
        stores.push(
          createWorldStore({ localPeerId: id, engines: () => ['simple'], send: (m) => stores[1 - id].handleMessage(m) }),
        );
      }
      stores[1].spawn({ id: 'ball' });
      stores[first].peerOpened();
      stores[second].peerOpened();
      expect(stores[0].get('ball')).toEqual(stores[1].get('ball'));
      stores[0].spawn({ id: 'h' });
      stores[1].spawn({ id: 'g' });
      expect([...stores[0].entities()]).toEqual([...stores[1].entities()]);
    }
  });

  it('ends with one world when both sides change things while joining', () => {
    const host = makeSide(0);
    const guest = makeSide(1);
    guest.store.spawn({ id: 'a' });
    host.store.peerOpened();
    guest.store.peerOpened();
    host.store.spawn({ id: 'b' });
    guest.store.spawn({ id: 'c' });
    guest.out.splice(0).forEach((m) => host.store.handleMessage(m));
    host.store.spawn({ id: 'd' });
    deliver(host, guest);
    expect(world(host)).toEqual(world(guest));
    expect([...host.store.entities()].map((e) => e.id)).toEqual(['a', 'c']);
  });

  it('leaves both sides with the same stamps, whatever their clocks said before', () => {
    const host = makeSide(0);
    const guest = makeSide(1);
    host.store.spawn({ id: 'a' });
    host.store.update('a', { scale: 2 });
    host.store.remove(host.store.spawn({ id: 'gone' }).id);
    for (let i = 0; i < 50; i++) guest.store.setPhysics({ engine: 'none', gravity: [0, i, 0] });
    guest.store.spawn({ id: 'a', scale: 5 });
    connect(host, guest);
    expectSame(host, guest);
    expect(host.store.get('a')?.scale).toBe(2);
    expect(snapshotWorld(host.store).tombstones).toEqual([]);
    // The side with the slower clock can still change what the other one had.
    host.store.update('a', { scale: 3 });
    host.store.setPhysics({ engine: 'none', gravity: [1, 1, 1] });
    deliver(host, guest);
    expectSame(host, guest);
    expect(guest.store.get('a')?.scale).toBe(3);
  });

  it('takes the peer\'s world all at once', () => {
    const { host: before, guest } = connected();
    before.store.spawn({ id: 'a' });
    guest.store.spawn({ id: 'b' });
    deliver(before, guest);
    guest.store.peerClosed();
    const host = makeSide(0);
    host.store.peerOpened();
    guest.store.peerOpened();
    guest.store.handleMessage(host.out.shift());
    host.changes.length = 0;
    while (guest.out.length > 1) host.store.handleMessage(guest.out.shift());
    expect(host.changes).toEqual([]);
    host.store.spawn({ id: 'early' });
    expect(host.out).toEqual([]);
    deliver(host, guest);
    expect(host.changes.map((c) => c.kind)).toEqual(['spawn', 'reset', 'physics', 'spawn', 'spawn']);
    expect(host.store.get('early')).toBeUndefined();
    expectSame(host, guest);
  });

  it('takes one hello per channel', () => {
    const { host, guest } = connected();
    guest.store.spawn({ id: 'ball' });
    host.store.handleMessage({ type: 'world_hello', v: 1, peer_id: 1, engines: [], entities: 0 });
    deliver(host, guest);
    expect(peerEngines(host.store)).toEqual(['none', 'simple']);
    expectSame(host, guest);
  });
});

describe('changes that cross on the wire', () => {
  /** A synced pair that both have `ball`, with nothing in flight. */
  function withBall(): { host: Side; guest: Side } {
    const pair = connected();
    pair.host.store.spawn({ id: 'ball', shape: sphere });
    deliver(pair.host, pair.guest);
    return pair;
  }

  it('settle two changes to one component on the later, or on the host\'s when level', () => {
    const { host, guest } = withBall();
    host.store.update('ball', { scale: 2 });
    guest.store.update('ball', { scale: 3 });
    deliver(host, guest);
    expectSame(host, guest);
    expect(guest.store.get('ball')?.scale).toBe(2);

    host.store.update('ball', { scale: 4 });
    guest.store.update('ball', { scale: 5 });
    guest.store.update('ball', { scale: null });
    host.changes.length = 0;
    guest.changes.length = 0;
    deliver(host, guest);
    expectSame(host, guest);
    expect('scale' in host.store.get('ball')!).toBe(false);
    // The side whose change stands is not told of the one that lost.
    expect(guest.changes).toEqual([]);
  });

  it('keep both changes to different components, pos and rot included', () => {
    const { host, guest } = withBall();
    host.store.update('ball', { material: { color: '#ff0000' }, pos: [1, 2, 3], tags: ['host'] });
    guest.store.update('ball', { label: { text: 'hi' }, rot: [1, 0, 0, 0], tags: ['guest'] });
    host.changes.length = 0;
    deliver(host, guest);
    expectSame(host, guest);
    expect(host.store.get('ball')).toMatchObject({
      material: { color: '#ff0000' }, pos: [1, 2, 3], label: { text: 'hi' }, rot: [1, 0, 0, 0], tags: ['host'],
    });
    expect(host.changes).toMatchObject([{ kind: 'update', patch: { label: { text: 'hi' }, rot: [1, 0, 0, 0] } }]);
    expect(host.changes[0]).not.toHaveProperty('patch.tags');
  });

  it('drop a velocity with the move it came with', () => {
    const { host, guest } = withBall();
    host.store.update('ball', { pos: [0, 5, 0] });
    guest.store.update('ball', { pos: [0, 1, 0], linvel: [9, 0, 0], angvel: [0, 9, 0] });
    host.changes.length = 0;
    deliver(host, guest);
    expect(host.changes).toMatchObject([{ kind: 'update', patch: { angvel: [0, 9, 0] } }]);
    expect(host.changes[0]).not.toHaveProperty('patch.linvel');
    guest.store.update('ball', { linvel: [0, 3, 0] });
    deliver(host, guest);
    expect(host.changes.at(-1)).toMatchObject({ patch: { linvel: [0, 3, 0] } });
  });

  it('can leave a body without a shape, the same on both sides, and it can be put right', () => {
    const { host, guest } = withBall();
    host.store.update('ball', { body: { type: 'dynamic' } });
    guest.store.update('ball', { shape: null });
    deliver(host, guest);
    expectSame(host, guest);
    expect(host.store.get('ball')).toMatchObject({ body: { type: 'dynamic' } });
    expect(host.store.get('ball')?.shape).toBeUndefined();
    host.store.update('ball', { pos: [1, 1, 1] });
    guest.store.peerClosed();
    guest.out.length = 0;
    const fresh = makeSide(0);
    connect(fresh, guest);
    expectSame(fresh, guest);
    fresh.store.update('ball', { shape: sphere });
    deliver(fresh, guest);
    expectSame(fresh, guest);
  });

  it('let a removal stand against an update', () => {
    for (const remover of [0, 1]) {
      const { host, guest } = withBall();
      const [a, b] = remover === 0 ? [host, guest] : [guest, host];
      a.store.remove('ball');
      for (let i = 1; i < 5; i++) b.store.update('ball', { scale: i });
      b.store.claim('ball');
      deliver(host, guest);
      expect(host.store.size).toBe(0);
      expectSame(host, guest);
    }
  });

  it('do not let an update or claim for an old entity reach a new one with its id', () => {
    const { host, guest } = withBall();
    host.store.remove('ball');
    host.store.spawn({ id: 'ball', tags: ['new'] });
    for (let i = 1; i < 9; i++) guest.store.update('ball', { scale: i });
    guest.store.claim('ball');
    deliver(host, guest);
    expectSame(host, guest);
    expect(guest.store.get('ball')).toEqual({
      id: 'ball', nid: 2, creator: 0, owner: 0, pos: [0, 1, 0], rot: [0, 0, 0, 1], tags: ['new'],
    });
  });

  it('settle a removal against a new spawn of the id on the later', () => {
    const early = withBall();
    early.guest.store.remove('ball');
    early.host.store.remove('ball');
    early.host.store.spawn({ id: 'ball' });
    deliver(early.host, early.guest);
    expectSame(early.host, early.guest);
    expect(early.host.store.size).toBe(1);

    const late = withBall();
    late.host.store.remove('ball');
    late.host.store.spawn({ id: 'ball' });
    for (let i = 1; i < 5; i++) late.guest.store.spawn({});
    late.guest.store.remove('ball');
    deliver(late.host, late.guest);
    expectSame(late.host, late.guest);
    expect(late.host.store.get('ball')).toBeUndefined();
  });

  it('settle one id spawned by both on the later', () => {
    const { host, guest } = connected();
    host.store.spawn({ id: 'goal' });
    guest.store.spawn({ id: 'other' });
    guest.store.spawn({ id: 'goal' });
    deliver(host, guest);
    expectSame(host, guest);
    expect(host.store.get('goal')?.creator).toBe(1);
  });

  it('settle a clear against a spawn on the later, keeping the physics', () => {
    const older = withBall();
    older.guest.store.spawn({ id: 'new' });
    older.guest.store.setPhysics({ engine: 'none', gravity: [0, 1, 0] });
    older.host.store.spawn({});
    older.host.store.clear();
    deliver(older.host, older.guest);
    expectSame(older.host, older.guest);
    expect(older.host.store.size).toBe(0);
    expect(older.host.store.physics.engine).toBe('none');

    const newer = withBall();
    newer.host.store.clear();
    newer.guest.store.spawn({ id: 'before' });
    newer.guest.store.spawn({ id: 'after' });
    newer.guest.changes.length = 0;
    deliver(newer.host, newer.guest);
    expectSame(newer.host, newer.guest);
    expect([...newer.host.store.entities()].map((e) => e.id)).toEqual(['after']);
    // The one that stays is left alone rather than spawned again.
    expect(newer.guest.changes.map((c) => c.kind)).toEqual(['remove', 'remove']);
  });

  it('settle two physics settings', () => {
    const { host, guest } = connected();
    host.store.setPhysics({ engine: 'none', gravity: [0, 1, 0] });
    guest.store.setPhysics({ engine: 'none', gravity: [0, 2, 0] });
    deliver(host, guest);
    expectSame(host, guest);
    expect(guest.store.physics.gravity).toEqual([0, 1, 0]);
    host.store.setPhysics({ engine: 'none', gravity: [0, 3, 0] });
    guest.store.setPhysics({ engine: 'none', gravity: [0, 4, 0] });
    guest.store.setPhysics({ engine: 'none', gravity: [0, 5, 0] });
    deliver(host, guest);
    expectSame(host, guest);
    expect(host.store.physics.gravity).toEqual([0, 5, 0]);
  });

  it('ignore what arrives late or twice', () => {
    const { host, guest } = connected();
    host.store.spawn({ id: 'ball' });
    host.store.update('ball', { scale: 2 });
    const old = structuredClone(host.out);
    deliver(host, guest);
    guest.store.update('ball', { scale: 3 });
    deliver(host, guest);
    guest.changes.length = 0;
    for (const msg of old) guest.store.handleMessage(msg);
    expect(guest.changes).toEqual([]);
    expectSame(host, guest);

    guest.store.remove('ball');
    const removal = structuredClone(guest.out);
    guest.store.clear();
    deliver(host, guest);
    guest.changes.length = 0;
    for (const msg of old) guest.store.handleMessage(msg);
    for (const msg of removal) host.store.handleMessage(msg);
    expect(guest.changes).toEqual([]);
    expectSame(host, guest);
  });

  it('remember a limited number of removals', () => {
    const { store } = makeSide(0);
    for (let i = 0; i < WORLD_MAX_TOMBSTONES + 10; i++) store.remove(store.spawn({ id: `e${i}` }).id);
    const { tombstones } = snapshotWorld(store);
    expect(tombstones).toHaveLength(WORLD_MAX_TOMBSTONES);
    expect(tombstones[0][0]).toBe('e10');
    store.clear();
    expect(snapshotWorld(store).tombstones).toEqual([]);
  });
});

describe('random changes on both sides', () => {
  /** mulberry32 */
  function random(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** Rebuilds the set of entities from the changes alone, as the scene does. */
  function follow(store: WorldStore): Map<string, WorldEntity> {
    const shown = new Map<string, WorldEntity>();
    store.subscribe((c) => {
      if (c.kind === 'reset') shown.clear();
      else if (c.kind === 'remove') expect(shown.delete(c.entity.id)).toBe(true);
      else if (c.kind === 'spawn') {
        expect(shown.has(c.entity.id)).toBe(false);
        shown.set(c.entity.id, c.entity);
      } else if (c.kind === 'update' || c.kind === 'owner') expect(shown.get(c.entity.id)).toBe(c.entity);
    });
    return shown;
  }

  it('end in the same world, through reconnects, reloads and live updates', () => {
    let changed = 0;
    const hashes = ['a', 'b', 'c'].map((c) => c.repeat(64));
    for (let seed = 1; seed <= 400; seed++) {
      const rnd = random(seed);
      const int = (n: number): number => Math.floor(rnd() * n);
      const pick = <T>(list: readonly T[]): T => list[int(list.length)];
      const sides = [makeSide(0), makeSide(1)];
      const shown = sides.map((s) => follow(s.store));
      const replace = (i: number): void => {
        sides[i] = { ...makeSide(i), out: sides[i].out };
        const { out } = sides[i];
        sides[i].store = createWorldStore({
          localPeerId: i, engines: () => ['none', 'simple'], send: (m) => out.push(structuredClone(m)),
        });
        shown[i] = follow(sides[i].store);
      };
      const reconnect = (): void => {
        for (const s of sides) {
          s.store.peerClosed();
          s.out.length = 0;
        }
        for (const s of rnd() < 0.5 ? sides : [...sides].reverse()) s.store.peerOpened();
      };
      const patch = (): EntityPatch => {
        const p: EntityPatch = {};
        if (rnd() < 0.3) p.pos = [int(9), int(9), int(9)];
        if (rnd() < 0.3) p.rot = pick([[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 0, 1]]);
        if (rnd() < 0.3) p.linvel = [int(9), 0, 0];
        if (rnd() < 0.3) p.scale = rnd() < 0.3 ? null : 1 + int(9);
        if (rnd() < 0.3) p.shape = rnd() < 0.4 ? null : { kind: 'sphere', size: [1 + int(9)] };
        if (rnd() < 0.3) p.body = rnd() < 0.4 ? null : { type: 'dynamic', mass: 1 + int(9) };
        if (rnd() < 0.3) p.label = rnd() < 0.3 ? null : { text: `t${int(99)}` };
        if (rnd() < 0.3) p.tags = rnd() < 0.3 ? null : [`t${int(99)}`];
        if (rnd() < 0.3) p.model = rnd() < 0.3 ? null : { asset: pick(hashes), scale: 1 + int(9) };
        if (rnd() < 0.3) p.sound = rnd() < 0.3 ? null : { asset: pick(hashes), loop: rnd() < 0.5 };
        if (rnd() < 0.3) p.material = rnd() < 0.3 ? null : { texture: pick(hashes) };
        return p;
      };
      const act = (i: number): void => {
        const { store } = sides[i];
        const id = pick(['a', 'b', 'c', 'd']);
        const what = rnd();
        try {
          if (what < 0.3) store.spawn({ id, scale: 1 + int(9), ...(rnd() < 0.3 ? { model: { asset: pick(hashes) } } : {}) });
          else if (what < 0.6) store.update(id, patch());
          else if (what < 0.75) store.remove(id);
          else if (what < 0.87) store.claim(id);
          else if (what < 0.93) store.setPhysics({ engine: 'none', gravity: [int(99), 0, 0] });
          else if (what < 0.96) store.clear();
          else store.spawn({ shape: sphere });
        } catch (err) {
          expect(err).toBeInstanceOf(WorldError);
        }
      };

      for (const s of sides) for (let n = int(4); n > 0; n--) act(s.store.localPeerId);
      reconnect();
      for (let step = 0; step < 120; step++) {
        const i = int(2);
        const what = rnd();
        if (what < 0.5) act(i);
        else if (what < 0.97) {
          for (let n = 1 + int(4); n > 0 && sides[i].out.length; n--) sides[1 - i].store.handleMessage(sides[i].out.shift());
        } else if (what < 0.985) {
          // A live update.
          const snapshot = JSON.parse(JSON.stringify(snapshotWorld(sides[i].store)));
          replace(i);
          restoreWorld(sides[i].store, snapshot);
        } else if (what < 0.995) reconnect();
        else {
          // A reload: the page starts over with an empty world.
          replace(i);
          reconnect();
        }
      }
      deliver(sides[0], sides[1]);
      expectSame(sides[0], sides[1], `seed ${seed}`);
      sides.forEach((s, i) => expect([...shown[i].values()].sort(byId)).toEqual([...s.store.entities()].sort(byId)));
      changed += sides[0].store.size;
    }
    expect(changed).toBeGreaterThan(400);
  });
});

describe('snapshotWorld / restoreWorld', () => {
  it('moves the world to a new store that carries on in sync, without telling the peer', () => {
    const { host, guest } = connected();
    host.store.setPhysics({ engine: 'none', gravity: [0, 0, 0] });
    host.store.spawn({ id: 'ball', shape: sphere });
    guest.store.claim('ball');
    deliver(host, guest);
    host.store.claim('ball');
    guest.store.claim('ball');
    deliver(host, guest);

    const snapshot = JSON.parse(JSON.stringify(snapshotWorld(host.store)));
    const next = makeSide(0);
    restoreWorld(next.store, snapshot);
    expect(world(next)).toEqual(world(host));
    expect(next.changes.map((c) => c.kind)).toEqual(['reset', 'physics', 'spawn']);
    next.store.peerOpened();
    expect(next.out).toEqual([]);

    next.store.claim('ball');
    next.store.spawn({ id: 'after' });
    deliver(next, guest);
    expect(guest.store.get('ball')?.owner).toBe(0);
    expect(world(guest)).toEqual(world(next));
  });

  it('keeps what decides between changes that are still crossing', () => {
    const { host, guest } = connected();
    host.store.spawn({ id: 'ball' });
    host.store.spawn({ id: 'gone' });
    deliver(host, guest);
    guest.store.update('ball', { scale: 5 });
    guest.store.setPhysics({ engine: 'none', gravity: [5, 0, 0] });
    host.store.update('ball', { scale: 2 });
    host.store.setPhysics({ engine: 'none', gravity: [2, 0, 0] });
    host.store.remove('gone');
    const next = makeSide(0);
    restoreWorld(next.store, JSON.parse(JSON.stringify(snapshotWorld(host.store))));
    expect(snapshotWorld(next.store)).toEqual(snapshotWorld(host.store));
    next.out.push(...host.out);
    deliver(next, guest);
    expectSame(next, guest);
    expect(guest.store.get('ball')?.scale).toBe(2);
    expect(guest.store.physics.gravity).toEqual([2, 0, 0]);
  });

  it('is a copy', () => {
    const { store } = makeSide(0);
    const ball = store.spawn({});
    const snapshot = snapshotWorld(store);
    store.setPose(ball.id, [5, 5, 5], [0, 0, 0, 1]);
    expect(snapshot.entities[0].pos).toEqual([0, 1, 0]);
  });
});

describe('a revision from nowhere', () => {
  it('is dropped, so the side that got it can still be heard', () => {
    const { host, guest } = connected();
    for (const rev of [WORLD_MAX_REV, WORLD_MAX_REV_JUMP + 100]) {
      guest.store.handleMessage({ type: 'world_physics', rev, physics: { engine: 'none', gravity: [0, 0, 0] } });
      guest.store.handleMessage({ type: 'world_spawn', rev, entity: { id: 'stray', nid: 7, creator: 0, owner: 0, pos: [0, 1, 0], rot: [0, 0, 0, 1] } });
    }
    expect(guest.store.physics.engine).toBe('simple');
    expect(guest.store.size).toBe(0);
    expect(snapshotWorld(guest.store).clock).toBeLessThan(10);

    guest.store.spawn({ id: 'after', shape: sphere });
    host.store.setPhysics({ engine: 'none', gravity: [0, 0, 0] });
    deliver(host, guest);
    expect(host.store.get('after')).toBeDefined();
    expectSame(host, guest);
  });

  it('does not let an ownership seq run away either', () => {
    const { host, guest } = connected();
    const ball = host.store.spawn({ id: 'ball', shape: sphere });
    deliver(host, guest);
    guest.store.handleMessage({ type: 'world_own', id: 'ball', nid: ball.nid, peer_id: 0, seq: WORLD_MAX_REV });
    expect(guest.store.claim('ball')).toBe(true);
    deliver(host, guest);
    expect(host.store.get('ball')!.owner).toBe(1);
  });

  it('a clock that climbed to the top starts again at the next join', () => {
    const guest = makeSide(1);
    guest.store.peerOpened();
    guest.out.length = 0;
    // A (faulty) host whose join is almost at the limit.
    const rev = WORLD_MAX_REV - 5;
    guest.store.handleMessage({ type: 'world_hello', v: 1, peer_id: 0, engines: ['simple'], entities: 1 });
    guest.store.handleMessage({ type: 'world_join', rev, physics: { engine: 'simple', gravity: [0, -9.81, 0] }, entities: 1 });
    guest.store.handleMessage({ type: 'world_spawn', rev: rev + 1, entity: { id: 'old', nid: 3, creator: 0, owner: 0, pos: [0, 1, 0], rot: [0, 0, 0, 1] } });
    expect(guest.store.size).toBe(1);
    expect(snapshotWorld(guest.store).clock).toBe(rev + 1);
    // A join at the very top has no room for its spawns and is not taken at all.
    const late = makeSide(1);
    late.store.peerOpened();
    late.store.handleMessage({ type: 'world_hello', v: 1, peer_id: 0, engines: ['simple'], entities: 0 });
    late.store.handleMessage({ type: 'world_join', rev: WORLD_MAX_REV, physics: { engine: 'none', gravity: [0, 0, 0] }, entities: 0 });
    expect(late.store.physics.engine).toBe('simple');

    // That host is gone; a fresh, empty one takes the guest's world, renumbered from the bottom.
    guest.store.peerClosed();
    guest.out.length = 0;
    const host = makeSide(0);
    connect(host, guest);
    expect(host.store.get('old')).toBeDefined();
    expect(snapshotWorld(guest.store).clock).toBeLessThan(10);
    expect(snapshotWorld(host.store).clock).toBeLessThan(10);
    host.store.update('old', { scale: 2 });
    guest.store.spawn({ id: 'new', shape: sphere });
    deliver(host, guest);
    expectSame(host, guest);
    expect(guest.store.get('old')!.scale).toBe(2);
  });
});

describe('engines that change after the hello', () => {
  it('are told to the peer, which sees a new list', () => {
    const engines = ['none', 'simple', 'rapier'];
    const out: WorldMessage[] = [];
    const store = createWorldStore({ localPeerId: 1, engines: () => engines, send: (msg) => out.push(structuredClone(msg)) });
    const guest: Side = { store, out, changes: [] };
    const host = makeSide(0);
    announceEngines(store);
    expect(out).toHaveLength(0);
    connect(host, guest);
    const before = peerEngines(host.store);
    expect(before).toEqual(['none', 'simple', 'rapier']);

    engines.pop();
    announceEngines(store);
    deliver(host, guest);
    expect(peerEngines(host.store)).toEqual(['none', 'simple']);
    expect(peerEngines(host.store)).not.toBe(before);
    // Kept across a live update of the page.
    const next = makeSide(0);
    restoreWorld(next.store, snapshotWorld(host.store));
    expect(peerEngines(next.store)).toEqual(['none', 'simple']);
  });
});

describe('audio_zone compatibility', () => {
  it('strips audio_zone for an N-1 peer without audio_zones: true and keeps it for a capable peer', () => {
    const oldOut: WorldMessage[] = [];
    const host = createWorldStore({ localPeerId: 0, engines: () => ['simple'], send: (m) => oldOut.push(structuredClone(m)) });
    host.peerOpened();
    host.handleMessage({ type: 'world_hello', v: 1, peer_id: 1, engines: ['simple'], entities: 0 });
    oldOut.length = 0;

    host.spawn({ id: 'booth', shape: sphere, audio_zone: { profile: 'muffled', gain: 0.1 } });
    expect(oldOut[0]).toMatchObject({ type: 'world_spawn' });
    expect((oldOut[0] as Extract<WorldMessage, { type: 'world_spawn' }>).entity).not.toHaveProperty('audio_zone');

    oldOut.length = 0;
    host.update('booth', { audio_zone: { profile: 'reverb', gain: 0.5 }, scale: 2 });
    expect(oldOut).toHaveLength(1);
    expect((oldOut[0] as Extract<WorldMessage, { type: 'world_update' }>).patch).toEqual({ scale: 2 });

    oldOut.length = 0;
    host.update('booth', { audio_zone: { profile: 'echo', gain: 0.7 } });
    expect(oldOut).toHaveLength(0);

    // Local update cannot remove shape while audio_zone remains.
    expect(() => host.update('booth', { shape: null })).toThrow(/audio_zone/);

    // Peer with audio_zones: true but without audio_zones_mic: true receives audio_zone with only mute_mic stripped.
    const midOut: WorldMessage[] = [];
    const midHost = createWorldStore({ localPeerId: 0, engines: () => ['simple'], send: (m) => midOut.push(structuredClone(m)) });
    midHost.peerOpened();
    midHost.handleMessage({ type: 'world_hello', v: 1, peer_id: 1, engines: ['simple'], entities: 0, audio_zones: true });
    midOut.length = 0;

    midHost.spawn({ id: 'booth', shape: sphere, audio_zone: { profile: 'muffled', gain: 0, mute_mic: true } });
    expect((midOut[0] as Extract<WorldMessage, { type: 'world_spawn' }>).entity.audio_zone).toEqual({ profile: 'muffled', gain: 0 });
    expect(midHost.get('booth')?.audio_zone).toEqual({ profile: 'muffled', gain: 0, mute_mic: true });

    midOut.length = 0;
    midHost.update('booth', { audio_zone: { profile: 'reverb', gain: 0.2, mute_mic: true } });
    expect((midOut[0] as Extract<WorldMessage, { type: 'world_update' }>).patch.audio_zone).toEqual({ profile: 'reverb', gain: 0.2 });

    // Capable peer receives audio_zone including mute_mic intact.
    const { host: h2, guest: g2 } = connected();
    h2.store.spawn({ id: 'booth', shape: sphere, audio_zone: { profile: 'cathedral', gain: 0.6, mute_mic: true } });
    deliver(h2, g2);
    expect(g2.store.get('booth')?.audio_zone).toEqual({ profile: 'cathedral', gain: 0.6, mute_mic: true });
  });
});

describe('a room of thousands', () => {
  const MANY = WORLD_FEW_ENTITIES_HELD + 100;
  const fill = (side: Side, count: number): void => {
    for (let i = 0; i < count; i++) side.store.spawn({});
  };

  it('is given whole to a friend who comes later', () => {
    const [host, guest] = [makeSide(0), makeSide(1)];
    fill(host, MANY);
    connect(host, guest);
    expect(guest.store.size).toBe(MANY);
    expectSame(host, guest);
  });

  it('tells a page from before only what it takes, in the hello and in the join', () => {
    const host = makeSide(0);
    fill(host, MANY);
    host.store.peerOpened();
    expect(host.out.splice(0)).toMatchObject([{ type: 'world_hello', entities: WORLD_FEW_ENTITIES_HELD }]);
    host.store.handleMessage({ type: 'world_hello', v: 1, peer_id: 1, engines: ['simple'], entities: 0 });
    expect(host.out[0]).toMatchObject({ type: 'world_join', entities: WORLD_FEW_ENTITIES_HELD });
    expect(host.out.filter((m) => m.type === 'world_spawn')).toHaveLength(WORLD_FEW_ENTITIES_HELD);
    // What is done from then on goes to it as ever.
    host.out.length = 0;
    host.store.remove('entity-1');
    expect(host.out).toMatchObject([{ type: 'world_remove', id: 'entity-1' }]);
  });
});

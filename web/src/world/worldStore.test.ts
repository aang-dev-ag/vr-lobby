import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORLD_MAX_ENTITIES,
  WORLD_NID_GUEST_MIN,
  WORLD_NID_HOST_MAX,
  WorldError,
  type WorldChange,
  type WorldMessage,
  type WorldStore,
} from './types.ts';
import { createWorldStore, peerEngines, restoreWorld, snapshotWorld } from './worldStore.ts';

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

function world(side: Side): unknown {
  return { physics: side.store.physics, entities: [...side.store.entities()] };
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
      { type: 'world_update', id: 'ball', patch: { pos: [0, 1e9, 0] } },
      { type: 'world_update', id: 'ball', patch: { shape: null } },
      { type: 'world_update', id: 'ghost', patch: { pos: [0, 0, 0] } },
      { type: 'world_remove', id: 'ghost' },
      { type: 'world_own', id: 'ghost', peer_id: 1, seq: 1 },
      // A nid that another entity already has.
      { type: 'world_spawn', entity: { ...ball, id: 'twin' } },
    ]) {
      host.store.handleMessage(msg);
    }
    expect(host.changes).toEqual([]);
    expect(host.store.size).toBe(1);
    expect(warn).toHaveBeenCalledTimes(4);
  });

  it('refuses a spawn from the peer beyond the cap', () => {
    const { host } = connected();
    for (let i = 0; i < WORLD_MAX_ENTITIES; i++) host.store.spawn({});
    host.store.handleMessage({
      type: 'world_spawn',
      entity: { id: 'extra', nid: 40000, creator: 1, owner: 1, pos: [0, 0, 0], rot: [0, 0, 0, 1] },
    });
    expect(host.store.size).toBe(WORLD_MAX_ENTITIES);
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
      { type: 'world_hello', v: 1, peer_id: 0, engines: ['none', 'simple'], entities: 1 },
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

  it('syncs again when the peer starts over on the same channel', () => {
    const { host, guest } = connected();
    host.store.spawn({ id: 'ball' });
    deliver(host, guest);
    const fresh = makeSide(1);
    fresh.store.peerOpened();
    deliver(host, fresh);
    expect(world(fresh)).toEqual(world(host));
    fresh.store.spawn({ id: 'more' });
    deliver(host, fresh);
    expect(host.store.get('more')).toBeDefined();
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

  it('is a copy', () => {
    const { store } = makeSide(0);
    const ball = store.spawn({});
    const snapshot = snapshotWorld(store);
    store.setPose(ball.id, [5, 5, 5], [0, 0, 0, 1]);
    expect(snapshot.entities[0].pos).toEqual([0, 1, 0]);
  });
});
